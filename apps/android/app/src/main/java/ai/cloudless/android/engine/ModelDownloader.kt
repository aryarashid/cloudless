package ai.cloudless.android.engine

import ai.cloudless.android.models.MobileModelDefinition
import ai.cloudless.android.models.formatBytes
import ai.cloudless.android.storage.ChatStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.MessageDigest
import java.util.UUID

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

class ModelDownloader(private val store: ChatStore) {
    private val reserveMutex = Mutex()
    private val reservedByAttempt = mutableMapOf<String, Long>()
    private val activeStagingFiles = mutableMapOf<String, String>()

    fun activeStagingFilenames(): Set<String> = synchronized(activeStagingFiles) {
        activeStagingFiles.values.toSet()
    }

    /** Clears orphaned cache & staging files atomically under the staging lock so live downloads cannot be unlinked. */
    fun clearCacheSafely() {
        synchronized(activeStagingFiles) {
            store.clearCache(activeStagingFiles.values.toSet())
        }
    }

    suspend fun download(
        model: MobileModelDefinition,
        attemptId: String = UUID.randomUUID().toString(),
        storageLimitGB: Int?,
        onProgress: (ModelDownloadProgress) -> Unit
    ): File = withContext(Dispatchers.IO) {
        reserveMutex.withLock {
            val usage = store.storageUsage(storageLimitGB)
            val alreadyReserved = reservedByAttempt.values.sum()
            val requiredHeadroom = alreadyReserved + model.sizeBytes + 512L * 1024L * 1024L
            if (usage.freeDiskBytes in 1 until requiredHeadroom) {
                throw IllegalStateException(
                    "Not enough free storage (${formatBytes(requiredHeadroom)} needed, ${formatBytes(usage.freeDiskBytes)} available)."
                )
            }
            if (storageLimitGB != null) {
                val limitBytes = storageLimitGB.toLong() * 1_073_741_824L
                if (usage.modelsBytes + alreadyReserved + model.sizeBytes > limitBytes) {
                    throw IllegalStateException(
                        "Downloading this model would exceed your $storageLimitGB GB Cloudless storage limit. Raise the cap or remove another model in Settings."
                    )
                }
            }
            reservedByAttempt[attemptId] = model.sizeBytes
        }

        store.modelsDir.mkdirs()
        // Stage on the same filesystem directory as destination so Files.move(ATOMIC_MOVE) is atomic.
        val stagingName = ".${model.id}-${attemptId}.part"
        val partial = File(store.modelsDir, stagingName)
        synchronized(activeStagingFiles) { activeStagingFiles[attemptId] = stagingName }

        val conn = (URL(model.downloadUrl).openConnection() as HttpURLConnection).apply {
            instanceFollowRedirects = true
            connectTimeout = 20_000
            readTimeout = 60_000
            setRequestProperty("User-Agent", "Cloudless-Android/1.0")
        }

        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("Download failed with HTTP $code.")
            }
            val total = conn.contentLengthLong.takeIf { it > 0L } ?: model.sizeBytes
            val digest = MessageDigest.getInstance("SHA-256")
            val buffer = ByteArray(128 * 1024)
            var received = 0L
            var lastTickMs = System.currentTimeMillis()
            var lastTickBytes = 0L

            conn.inputStream.use { input ->
                FileOutputStream(partial).use { output ->
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val read = input.read(buffer)
                        if (read < 0) break
                        output.write(buffer, 0, read)
                        digest.update(buffer, 0, read)
                        received += read

                        val now = System.currentTimeMillis()
                        if (now - lastTickMs >= 200L) {
                            val dtSec = (now - lastTickMs) / 1000.0
                            val speed = if (dtSec > 0) (received - lastTickBytes) / dtSec else 0.0
                            lastTickMs = now
                            lastTickBytes = received
                            onProgress(
                                ModelDownloadProgress(
                                    modelId = model.id,
                                    receivedBytes = received,
                                    totalBytes = total,
                                    speedBytesPerSecond = speed,
                                    phase = DownloadPhase.DOWNLOADING
                                )
                            )
                        }
                    }
                }
            }

            currentCoroutineContext().ensureActive()
            onProgress(
                ModelDownloadProgress(
                    modelId = model.id,
                    receivedBytes = total,
                    totalBytes = total,
                    speedBytesPerSecond = 0.0,
                    phase = DownloadPhase.VERIFYING
                )
            )

            val actualHex = digest.digest().joinToString("") { "%02x".format(it) }
            if (!actualHex.equals(model.sha256, ignoreCase = true)) {
                throw IllegalStateException("SHA-256 verification failed. The download was discarded.")
            }

            // Final cancellation gate immediately before same-volume atomic publication.
            currentCoroutineContext().ensureActive()
            val dest = store.modelFile(model)
            Files.move(
                partial.toPath(),
                dest.toPath(),
                StandardCopyOption.ATOMIC_MOVE,
                StandardCopyOption.REPLACE_EXISTING
            )
            dest
        } finally {
            partial.delete()
            conn.disconnect()
            synchronized(activeStagingFiles) { activeStagingFiles.remove(attemptId) }
            withContext(NonCancellable) {
                reserveMutex.withLock {
                    reservedByAttempt.remove(attemptId)
                }
            }
        }
    }
}
