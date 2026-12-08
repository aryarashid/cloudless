package ai.cloudless.android.engine

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.TimeUnit

/** What the picture engine is doing, for the line under a picture that is on its way. */
enum class PicturePhase { LOADING, DRAWING, FINISHING }

/**
 * Runs the bundled stable-diffusion.cpp `sd-cli` (shipped as libsd_cli.so so Android may run it
 * from nativeLibraryDir) once per picture. The process ends after each picture, so it holds no
 * memory between pictures. Stop ends the process.
 */
class PictureEngine(private val nativeLibraryDir: String) {
    private val mutex = Mutex()
    private val binary: File get() = File(nativeLibraryDir, "libsd_cli.so")

    fun isInstalled(): Boolean = binary.canExecute()

    suspend fun generate(
        modelFile: File,
        prompt: String,
        output: File,
        threads: Int,
        onPhase: (PicturePhase) -> Unit = {}
    ): File = mutex.withLock {
        withContext(Dispatchers.IO) {
            output.parentFile?.mkdirs()
            val partial = File(output.parentFile, ".${output.name}.part.png")
            partial.delete()
            val process = ProcessBuilder(pictureArguments(binary.absolutePath, modelFile.absolutePath, prompt, partial.absolutePath, threads))
                .redirectErrorStream(true)
                .start()
            val tail = StringBuilder()
            // Lines that arrive after this call ends report nothing, so a late one can't revive the status.
            val reporting = java.util.concurrent.atomic.AtomicBoolean(true)
            val reader = Thread({
                runCatching {
                    process.inputStream.bufferedReader().forEachLine { line ->
                        pictureEngineLinePhase(line)?.let { if (reporting.get()) onPhase(it) }
                        synchronized(tail) {
                            tail.append(line).append('\n')
                            if (tail.length > 4096) tail.delete(0, tail.length - 4096)
                        }
                    }
                }
            }, "cloudless-picture-engine").apply {
                isDaemon = true
                start()
            }
            try {
                onPhase(PicturePhase.LOADING)
                val started = System.nanoTime()
                while (!process.waitFor(200, TimeUnit.MILLISECONDS)) {
                    currentCoroutineContext().ensureActive()
                    if (System.nanoTime() - started > TimeUnit.MINUTES.toNanos(TIMEOUT_MINUTES)) {
                        throw IllegalStateException("The picture took more than $TIMEOUT_MINUTES minutes, so it was stopped.")
                    }
                }
                reader.join(1_000)
                val code = process.exitValue()
                if (code != 0 || !isPng(partial)) {
                    val detail = synchronized(tail) { pictureEngineFailure(tail.toString()) }
                    throw IllegalStateException(detail ?: "The picture engine stopped before the picture was done (code $code).")
                }
                if (!partial.renameTo(output)) {
                    partial.copyTo(output, overwrite = true)
                }
                output
            } finally {
                reporting.set(false)
                if (process.isAlive) {
                    process.destroy()
                    if (!process.waitFor(500, TimeUnit.MILLISECONDS)) process.destroyForcibly()
                }
                partial.delete()
            }
        }
    }

    companion object {
        private const val TIMEOUT_MINUTES = 5L
    }
}

/** The engine's arguments for one 512 × 512 picture from a one-step model. A random seed each time. */
internal fun pictureArguments(binary: String, model: String, prompt: String, output: String, threads: Int): List<String> = listOf(
    binary,
    "-m", model,
    "-p", prompt,
    "-o", output,
    "-W", "512",
    "-H", "512",
    "--steps", "1",
    "--cfg-scale", "1",
    "-s", "-1",
    "-t", threads.coerceIn(1, 8).toString()
)

/** Threads for the picture engine: the phone's fast cores, which are about half of them. */
internal fun pictureThreads(cores: Int): Int = (cores / 2).coerceIn(2, 4)

/** The phase a line of engine output starts, if any. */
internal fun pictureEngineLinePhase(line: String): PicturePhase? = when {
    line.contains("sampling started") -> PicturePhase.DRAWING
    line.contains("sampling completed") -> PicturePhase.FINISHING
    else -> null
}

/** A plain sentence for a failed picture, from the engine's last lines. */
internal fun pictureEngineFailure(log: String): String? {
    val lower = log.lowercase()
    return when {
        "out of memory" in lower || "failed to allocate" in lower || "bad_alloc" in lower ->
            "The phone ran out of memory while drawing. Close other apps and try again."
        "load" in lower && ("failed" in lower || "error" in lower) && "model" in lower ->
            "The picture model couldn't be read. Remove it in Settings and ask for a picture again to download it fresh."
        else -> null
    }
}

private fun isPng(file: File): Boolean {
    if (!file.isFile || file.length() < 64) return false
    val magic = ByteArray(8)
    file.inputStream().use { if (it.read(magic) != 8) return false }
    return magic.contentEquals(byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A))
}
