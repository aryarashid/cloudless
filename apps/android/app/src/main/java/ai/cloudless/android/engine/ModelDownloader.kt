package ai.cloudless.android.engine

import ai.cloudless.android.models.MobileModelDefinition
import ai.cloudless.android.models.formatBytes
import ai.cloudless.android.storage.ChatStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

enum class DownloadPhase { DOWNLOADING, VERIFYING }

data class ModelDownloadProgress(
    val modelId: String,
    val receivedBytes: Long,
    val totalBytes: Long,
    val speedBytesPerSecond: Double,
    val phase: DownloadPhase
) {
    val fraction: Float
        get() = if (totalBytes <= 0L) 0f else (receivedBytes.toFloat() / totalBytes.toFloat()).coerceIn(0f, 1f)
}

class ModelDownloader(
    private val store: ChatStore,
    private val connect: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection }
) {
    private val active = mutableMapOf<String, MobileModelDefinition>()

    fun clearCacheSafely() = store.clearCache(emptySet())

    fun discardPartial(model: MobileModelDefinition) = synchronized(active) {
        check(model.id !in active) { "Pause this download before deleting it." }
        Files.deleteIfExists(store.partialFile(model).toPath())
    }

    private fun reserve(model: MobileModelDefinition, limitGB: Int?) = synchronized(active) {
        check(model.id !in active) { "This model is already downloading." }
        val usage = store.storageUsage(limitGB)
        val files = store.downloadsDir.listFiles().orEmpty().associate { it.name to it.length() }
        val models = active.values + model
        val remaining = models.sumOf { (it.sizeBytes - (files[store.partialFile(it).name] ?: 0L)).coerceAtLeast(0L) }
        val required = remaining + 512L * 1024 * 1024
        check(usage.freeDiskBytes !in 1 until required) {
            "Not enough free storage (${formatBytes(required)} needed, ${formatBytes(usage.freeDiskBytes)} available)."
        }
        check(limitGB == null || usage.modelsBytes + files.values.sum() + remaining <= limitGB * 1_073_741_824L) {
            "Downloading this model would exceed your $limitGB GB Cloudless storage limit. Raise the cap or remove another model in Settings."
        }
        active[model.id] = model
    }

    suspend fun download(
        model: MobileModelDefinition,
        storageLimitGB: Int?,
        onProgress: (ModelDownloadProgress) -> Unit
    ): File = withContext(Dispatchers.IO) {
        reserve(model, storageLimitGB)
        val partial = store.partialFile(model)
        try {
            if (partial.length() > model.sizeBytes) Files.delete(partial.toPath())
            var useRange = true
            while (partial.length() < model.sizeBytes) {
                currentCoroutineContext().ensureActive()
                val offset = if (useRange) partial.length() else 0L
                val conn = connect(URL(model.downloadUrl)).apply {
                    instanceFollowRedirects = true
                    connectTimeout = 20_000
                    readTimeout = 60_000
                    setRequestProperty("User-Agent", "Cloudless-Android/1.0")
                    setRequestProperty("Accept-Encoding", "identity")
                    if (offset > 0) setRequestProperty("Range", "bytes=$offset-")
                }
                try {
                    withCancellableClose(closeOnCancel = { conn.disconnect() }) {
                        val code = conn.responseCode
                        if (code == 416 && offset > 0) {
                            useRange = false
                        } else {
                            val range = responseRange(code, conn.getHeaderField("Content-Range"), conn.contentLengthLong, offset, model.sizeBytes)
                            readResponse(conn, partial, model, range, onProgress)
                            useRange = true
                        }
                    }
                } finally {
                    conn.disconnect()
                }
            }
            currentCoroutineContext().ensureActive()
            onProgress(ModelDownloadProgress(model.id, model.sizeBytes, model.sizeBytes, 0.0, DownloadPhase.VERIFYING))
            val digest = MessageDigest.getInstance("SHA-256")
            partial.inputStream().use { input ->
                val buffer = ByteArray(1024 * 1024)
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val count = input.read(buffer)
                    if (count < 0) break
                    digest.update(buffer, 0, count)
                }
            }
            if (!digest.digest().joinToString("") { "%02x".format(it) }.equals(model.sha256, ignoreCase = true)) {
                Files.delete(partial.toPath())
                error("SHA-256 verification failed. The download was discarded.")
            }
            currentCoroutineContext().ensureActive()
            val dest = store.modelFile(model)
            Files.move(partial.toPath(), dest.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
            dest
        } finally {
            synchronized(active) { active.remove(model.id) }
        }
    }

    private suspend fun readResponse(conn: HttpURLConnection, partial: File, model: MobileModelDefinition,
                                     range: LongRange, onProgress: (ModelDownloadProgress) -> Unit) {
        val buffer = ByteArray(128 * 1024)
        var received = range.first
        var lastBytes = received
        var lastMs = System.nanoTime()
        conn.inputStream.use { input ->
            FileOutputStream(partial, received > 0).use { output ->
                while (true) {
                    currentCoroutineContext().ensureActive()
                    val read = input.read(buffer)
                    if (read < 0) break
                    check(read <= range.last + 1 - received) { "The server returned too many bytes." }
                    output.write(buffer, 0, read)
                    received += read
                    val now = System.nanoTime()
                    val elapsed = (now - lastMs) / 1e9
                    if (elapsed >= 0.25) {
                        onProgress(ModelDownloadProgress(model.id, received, model.sizeBytes, (received - lastBytes) / elapsed, DownloadPhase.DOWNLOADING))
                        lastBytes = received
                        lastMs = now
                    }
                }
            }
        }
        check(received == range.last + 1) { "The download was interrupted. Resume to continue." }
    }

    companion object {
        internal fun responseRange(code: Int, header: String?, length: Long, offset: Long, total: Long): LongRange {
            val range = when (code) {
                200 -> 0L until total
                206 -> {
                    val match = Regex("""bytes (\d+)-(\d+)/(\d+)""").matchEntire(header.orEmpty())
                    val (start, end, size) = match?.groupValues?.drop(1)?.map { it.toLongOrNull() }
                        ?: error("The server returned an invalid byte range.")
                    check(start == offset && end != null && end in offset until total && size == total) {
                        "The server returned an unexpected byte range."
                    }
                    offset..end
                }
                else -> error("Download failed with HTTP $code.")
            }
            check(length < 0 || length == range.last - range.first + 1) { "The server returned an unexpected model size." }
            return range
        }
    }
}
