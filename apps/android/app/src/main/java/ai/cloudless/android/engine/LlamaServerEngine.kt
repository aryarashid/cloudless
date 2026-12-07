package ai.cloudless.android.engine

import android.net.LocalSocket
import android.net.LocalSocketAddress
import ai.cloudless.android.models.MobileModelDefinition
import ai.cloudless.android.models.textOr
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.InputStream
import java.io.InputStreamReader
import java.io.BufferedReader
import java.security.SecureRandom
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

data class InferenceTurn(val role: String, val content: String)

internal fun phoneContextTokens(model: MobileModelDefinition, ramGB: Int): Int =
    minOf(model.contextLength, if (ramGB >= 8) 4096 else 2048)

/** Room kept free in the context for the reply when older turns are trimmed. */
private const val REPLY_TOKEN_RESERVE = 1024

internal fun clipInferenceTurns(turns: List<InferenceTurn>, contextTokens: Int): List<InferenceTurn> {
    // Three UTF-8 bytes per token. Counting bytes keeps Chinese, Japanese and Korean text, which
    // takes about a token per character, inside the window. Plain English counts the same as before.
    val byteBudget = (contextTokens - REPLY_TOKEN_RESERVE).coerceAtLeast(0).toLong() * 3
    val lastUserIndex = turns.indexOfLast { it.role == "user" }
    val sizes = turns.map { it.content.toByteArray(Charsets.UTF_8).size.toLong() }
    var byteCount = sizes.sum()
    // Preserve instructions and the current question, even if those alone exceed the estimate.
    val kept = turns.filterIndexed { index, turn ->
        if (byteCount > byteBudget && turn.role != "system" && index != lastUserIndex) {
            byteCount -= sizes[index]
            false
        } else true
    }
    return alternateInferenceTurns(kept)
}

/**
 * Some chat templates, Gemma's among them, refuse a history that opens with a reply or has two
 * turns in a row from the same side. Trimming can leave a reply first, and a reply stopped before
 * its first word leaves two questions together. A leading reply is dropped and neighbours are joined.
 */
internal fun alternateInferenceTurns(turns: List<InferenceTurn>): List<InferenceTurn> {
    val result = ArrayList<InferenceTurn>(turns.size)
    for (turn in turns) {
        val last = result.lastOrNull()
        if (turn.role == "assistant" && (last == null || last.role == "system")) continue
        if (last != null && last.role == turn.role && turn.role != "system") {
            result[result.lastIndex] = last.copy(content = last.content + "\n\n" + turn.content)
        } else {
            result.add(turn)
        }
    }
    return result
}

/** The most of an error reply that is read. The reason sits in the first few hundred bytes. */
private const val ERROR_BODY_LIMIT = 8 * 1024

/** Reads the body of a failed reply, stopping at its stated length, its last chunk or the cap. */
internal fun readInferenceErrorBody(input: InputStream, chunked: Boolean, contentLength: Int?): String {
    val source = if (chunked) LlamaServerEngine.ChunkedInputStream(input) else input
    val limit = (contentLength ?: ERROR_BODY_LIMIT).coerceIn(0, ERROR_BODY_LIMIT)
    val buffer = ByteArray(limit)
    var total = 0
    while (total < limit) {
        val n = source.read(buffer, total, limit - total)
        if (n <= 0) break
        total += n
    }
    return String(buffer, 0, total, Charsets.UTF_8)
}

/** Turns a failed reply from llama-server into the sentence shown in the chat. */
internal fun inferenceHttpErrorMessage(status: Int, body: String): String =
    inferenceHttpErrorMessage(status, runCatching { JSONObject(body).optJSONObject("error") }.getOrNull())

/** The same sentence from the reply's error object. A type or message set to null counts as left out. */
internal fun inferenceHttpErrorMessage(status: Int, error: JSONObject?): String {
    val type = error?.textOr("type").orEmpty()
    val message = error?.textOr("message").orEmpty().trim()
    if (type == "exceed_context_size_error" || message.contains("exceeds the available context size")) {
        return "This message is too long for the model on this phone. Shorten it or start a new chat."
    }
    return message.ifEmpty { "Local inference server returned HTTP $status." }
}

/**
 * The sentence shown for an error sent in the middle of a streamed reply. A message set to null,
 * left empty or made only of spaces counts as left out, because the error bar hides a blank sentence.
 */
internal fun streamErrorMessage(error: JSONObject): String =
    error.textOr("message").ifBlank { "Local inference reported an error." }

/**
 * The answer text and the thinking text in one piece of a streamed reply. The server opens
 * every reply with "content": null, and that must not be read as text.
 */
internal fun streamDeltaText(delta: JSONObject): Pair<String, String> {
    val content = delta.textOr("content")
    val reasoning = delta.textOr("reasoning_content").ifEmpty { delta.textOr("reasoning") }
    return content to reasoning
}

data class InferenceChunk(
    val textDelta: String,
    val reasoningDelta: String,
    val tokensPerSecond: Double?
)

/**
 * Manages the bundled pinned llama.cpp b12973 arm64 llama-server binary unpacked by Android
 * into nativeLibraryDir as libllama_server.so.
 *
 * Security & lifecycle guarantees:
 * - Binds exclusively to an app-private filesystem Unix domain socket inside a 0700 directory
 *   under filesDir (unreachable by any other Android UID / SELinux context; zero TCP ports).
 * - Also enforces a per-session 256-bit LLAMA_API_KEY env secret as defense in depth.
 * - Continuously drains child stdout/stderr in a daemon thread into a bounded 4 KB tail.
 * - Only exposes a verified session after readiness succeeds; cancellation or failure during
 *   startup terminates the child and deletes its socket immediately.
 */
class LlamaServerEngine(
    private val nativeLibraryDir: String,
    private val runtimeSocketDir: File
) {
    private data class VerifiedSession(
        val process: Process,
        val drainThread: Thread,
        val modelId: String,
        val socketFile: File,
        val apiKey: String
    )

    private val mutex = Mutex()
    private val sessionLock = Any()
    private var verifiedSession: VerifiedSession? = null
    private var startingProcess: Process? = null
    private val logTail = StringBuilder()

    fun isLocalBinaryPresent(): Boolean = File(nativeLibraryDir, "libllama_server.so").canExecute()

    suspend fun stop() = mutex.withLock {
        stopBlocking()
    }

    /** Safe to call from ViewModel.onCleared() outside any cancelled coroutine scope. */
    fun stopBlocking() {
        synchronized(sessionLock) {
            startingProcess?.let { p ->
                runCatching { p.destroy() }
                runCatching { p.destroyForcibly() }
            }
            startingProcess = null

            verifiedSession?.let { s ->
                runCatching { s.process.destroy() }
                runCatching { s.process.destroyForcibly() }
                s.drainThread.interrupt()
                runCatching { s.socketFile.delete() }
            }
            verifiedSession = null
        }
    }

    suspend fun streamLocal(
        modelDef: MobileModelDefinition,
        modelFile: File,
        ramGB: Int,
        turns: List<InferenceTurn>,
        systemPrompt: String,
        enableThinking: Boolean,
        onChunk: (InferenceChunk) -> Unit
    ) {
        val session = ensureServerRunning(modelDef, modelFile, ramGB)
        streamUnixSse(
            socketFile = session.socketFile,
            bearerToken = session.apiKey,
            modelId = modelDef.id,
            turns = turns,
            systemPrompt = systemPrompt,
            contextTokens = phoneContextTokens(modelDef, ramGB),
            enableThinking = enableThinking,
            onChunk = onChunk
        )
    }

    private suspend fun ensureServerRunning(
        modelDef: MobileModelDefinition,
        modelFile: File,
        ramGB: Int
    ): VerifiedSession = mutex.withLock {
        val existing = synchronized(sessionLock) { verifiedSession }
        if (existing != null && existing.process.isAlive && existing.modelId == modelDef.id && existing.socketFile.exists()) {
            return existing
        }
        stopBlocking()

        val binary = File(nativeLibraryDir, "libllama_server.so")
        if (!binary.exists()) {
            throw IllegalStateException("Bundled on-device llama-server runtime is not installed for this ABI.")
        }

        // Create app-private 0700 socket directory and clean up any stale sockets from prior crashes.
        runtimeSocketDir.mkdirs()
        runtimeSocketDir.setReadable(false, false)
        runtimeSocketDir.setWritable(false, false)
        runtimeSocketDir.setExecutable(false, false)
        runtimeSocketDir.setReadable(true, true)
        runtimeSocketDir.setWritable(true, true)
        runtimeSocketDir.setExecutable(true, true)
        runtimeSocketDir.listFiles()?.forEach { it.delete() }

        val socketFile = File(runtimeSocketDir, "llama-${UUID.randomUUID().toString().take(12)}.sock")
        val sessionKey = generateApiKey()
        val ctxSize = phoneContextTokens(modelDef, ramGB)
        val threads = (Runtime.getRuntime().availableProcessors() - 1).coerceIn(2, 6)

        val pb = ProcessBuilder(
            binary.absolutePath,
            "--model", modelFile.absolutePath,
            "--host", socketFile.absolutePath,
            "--jinja",
            "--parallel", "1",
            "--ctx-size", ctxSize.toString(),
            "--threads", threads.toString(),
            "--flash-attn", "auto"
        ).apply {
            environment()["LD_LIBRARY_PATH"] = nativeLibraryDir
            environment()["LLAMA_API_KEY"] = sessionKey
            redirectErrorStream(true)
        }

        val started = pb.start()
        val drainer = Thread({
            runCatching {
                BufferedReader(InputStreamReader(started.inputStream, Charsets.UTF_8)).use { reader ->
                    val buf = CharArray(1024)
                    while (!Thread.currentThread().isInterrupted) {
                        val n = reader.read(buf)
                        if (n < 0) break
                        synchronized(logTail) {
                            logTail.append(buf, 0, n)
                            if (logTail.length > 4096) {
                                logTail.delete(0, logTail.length - 4096)
                            }
                        }
                    }
                }
            }
        }, "cloudless-llama-drain").apply {
            isDaemon = true
            start()
        }

        synchronized(sessionLock) {
            synchronized(logTail) { logTail.setLength(0) }
            startingProcess = started
        }

        try {
            val ready = waitForSocketReady(started, socketFile, sessionKey)
            if (!ready) {
                throw IllegalStateException("Local model ${modelDef.displayName} failed to initialize. Try a smaller model.")
            }
            val verified = VerifiedSession(started, drainer, modelDef.id, socketFile, sessionKey)
            synchronized(sessionLock) {
                startingProcess = null
                verifiedSession = verified
            }
            verified
        } catch (t: Throwable) {
            // Never retain an unverified or cancelled child process.
            runCatching { started.destroy() }
            runCatching { started.destroyForcibly() }
            drainer.interrupt()
            runCatching { socketFile.delete() }
            synchronized(sessionLock) {
                if (startingProcess === started) startingProcess = null
            }
            throw t
        }
    }

    private suspend fun waitForSocketReady(proc: Process, socketFile: File, token: String): Boolean =
        withContext(Dispatchers.IO) {
            val deadline = System.currentTimeMillis() + 60_000L
            while (System.currentTimeMillis() < deadline) {
                currentCoroutineContext().ensureActive()
                if (!proc.isAlive) return@withContext false
                if (socketFile.exists()) {
                    val status = unixHttpGetStatus(socketFile, "/v1/models", token)
                    if (status == 200) return@withContext true
                }
                delay(250L)
            }
            false
        }

    private fun unixHttpGetStatus(socketFile: File, path: String, token: String): Int = runCatching {
        LocalSocket(LocalSocket.SOCKET_STREAM).use { sock ->
            sock.connect(LocalSocketAddress(socketFile.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
            sock.soTimeout = 2_000
            val req = "GET $path HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer $token\r\nConnection: close\r\n\r\n"
            sock.outputStream.write(req.toByteArray(Charsets.US_ASCII))
            sock.outputStream.flush()
            val statusLine = readAsciiLine(BufferedInputStream(sock.inputStream)) ?: return -1
            statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: -1
        }
    }.getOrDefault(-1)

    private suspend fun streamUnixSse(
        socketFile: File,
        bearerToken: String,
        modelId: String,
        turns: List<InferenceTurn>,
        systemPrompt: String,
        contextTokens: Int,
        enableThinking: Boolean,
        onChunk: (InferenceChunk) -> Unit
    ) = withContext(Dispatchers.IO) {
        val messages = JSONArray()
        val requestTurns = buildList {
            if (systemPrompt.isNotBlank()) add(InferenceTurn("system", systemPrompt))
            addAll(turns)
        }
        for (turn in clipInferenceTurns(requestTurns, contextTokens)) {
            messages.put(JSONObject().put("role", turn.role).put("content", turn.content))
        }
        val payload = JSONObject()
            .put("model", modelId)
            .put("stream", true)
            .put("temperature", 0.65)
            .put("messages", messages)
            .put("chat_template_kwargs", JSONObject().put("enable_thinking", enableThinking))
        val bodyBytes = payload.toString().toByteArray(Charsets.UTF_8)

        currentCoroutineContext().ensureActive()
        LocalSocket(LocalSocket.SOCKET_STREAM).use { sock ->
            withCancellableClose(
                closeOnCancel = {
                    runCatching { sock.shutdownInput() }
                    runCatching { sock.close() }
                }
            ) {
                sock.connect(LocalSocketAddress(socketFile.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
                sock.soTimeout = 120_000

                val headers = buildString {
                    append("POST /v1/chat/completions HTTP/1.1\r\n")
                    append("Host: localhost\r\n")
                    append("Authorization: Bearer ").append(bearerToken).append("\r\n")
                    append("Content-Type: application/json\r\n")
                    append("Accept: text/event-stream\r\n")
                    append("Content-Length: ").append(bodyBytes.size).append("\r\n")
                    append("Connection: close\r\n\r\n")
                }
                sock.outputStream.write(headers.toByteArray(Charsets.US_ASCII))
                sock.outputStream.write(bodyBytes)
                sock.outputStream.flush()

                val input = BufferedInputStream(sock.inputStream)
                val statusLine = readAsciiLine(input)
                    ?: throw IllegalStateException("Local inference server closed connection without a response.")
                val statusCode = statusLine.split(" ").getOrNull(1)?.toIntOrNull() ?: 500
                var chunked = false
                var contentLength: Int? = null
                while (true) {
                    val h = readAsciiLine(input) ?: break
                    if (h.isEmpty()) break
                    if (h.startsWith("Transfer-Encoding:", ignoreCase = true) && h.contains("chunked", ignoreCase = true)) {
                        chunked = true
                    }
                    if (h.startsWith("Content-Length:", ignoreCase = true)) {
                        contentLength = h.substringAfter(':').trim().toIntOrNull()
                    }
                }
                if (statusCode !in 200..299) {
                    // The body says why. Never wait long for it: the status alone still makes a message.
                    sock.soTimeout = 2_000
                    val errorBody = runCatching { readInferenceErrorBody(input, chunked, contentLength) }.getOrDefault("")
                    throw IllegalStateException(inferenceHttpErrorMessage(statusCode, errorBody))
                }

                val bodyStream: InputStream = if (chunked) ChunkedInputStream(input) else input
                val startedMs = System.currentTimeMillis()
                var tokenCount = 0
                var receivedDone = false

                BufferedReader(InputStreamReader(bodyStream, Charsets.UTF_8)).use { reader ->
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val line = reader.readLine() ?: break
                        if (!line.startsWith("data: ")) continue
                        val data = line.removePrefix("data: ").trim()
                        if (data == "[DONE]") {
                            receivedDone = true
                            break
                        }
                        val obj = runCatching { JSONObject(data) }.getOrNull() ?: continue
                        obj.optJSONObject("error")?.let { errObj ->
                            throw IllegalStateException(streamErrorMessage(errObj))
                        }
                        val delta = obj.optJSONArray("choices")?.optJSONObject(0)?.optJSONObject("delta") ?: continue
                        val (content, reasoning) = streamDeltaText(delta)
                        if (content.isNotEmpty() || reasoning.isNotEmpty()) {
                            tokenCount += 1
                            val elapsedSec = ((System.currentTimeMillis() - startedMs) / 1000.0).coerceAtLeast(0.05)
                            onChunk(InferenceChunk(content, reasoning, tokenCount / elapsedSec))
                        }
                    }
                }
                currentCoroutineContext().ensureActive()
                if (!receivedDone) {
                    throw IllegalStateException("Local inference stream ended unexpectedly before finishing.")
                }
            }
        }
    }

    private fun readAsciiLine(input: InputStream): String? {
        val buf = ByteArrayOutputStream()
        var sawAny = false
        while (true) {
            val b = input.read()
            if (b < 0) return if (sawAny) buf.toString("ISO-8859-1") else null
            sawAny = true
            if (b == '\n'.code) break
            if (b != '\r'.code) buf.write(b)
        }
        return buf.toString("ISO-8859-1")
    }

    internal class ChunkedInputStream(private val source: InputStream) : InputStream() {
        private var remaining = 0
        private var eof = false

        override fun read(): Int {
            val single = ByteArray(1)
            val n = read(single, 0, 1)
            return if (n <= 0) -1 else (single[0].toInt() and 0xFF)
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (eof) return -1
            if (remaining == 0) {
                val sizeLine = readLine() ?: run { eof = true; return -1 }
                val hex = sizeLine.substringBefore(';').trim()
                val nextSize = hex.toIntOrNull(16) ?: run { eof = true; return -1 }
                if (nextSize == 0) {
                    eof = true
                    return -1
                }
                remaining = nextSize
            }
            val toRead = minOf(len, remaining)
            val n = source.read(b, off, toRead)
            if (n < 0) {
                eof = true
                return -1
            }
            remaining -= n
            if (remaining == 0) {
                // Consume trailing CRLF after chunk payload.
                readLine()
            }
            return n
        }

        private fun readLine(): String? {
            val buf = ByteArrayOutputStream()
            var saw = false
            while (true) {
                val c = source.read()
                if (c < 0) return if (saw) buf.toString("ISO-8859-1") else null
                saw = true
                if (c == '\n'.code) break
                if (c != '\r'.code) buf.write(c)
            }
            return buf.toString("ISO-8859-1")
        }
    }

    private fun generateApiKey(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return bytes.joinToString("") { "%02x".format(it) }
    }
}

private val cancelCloseDispatcher = Dispatchers.IO.limitedParallelism(1)

/**
 * Runs a blocking I/O [block] and invokes [closeOnCancel] as soon as coroutine cancellation starts,
 * rather than waiting for the blocked read to unwind first.
 */
internal suspend fun <T> withCancellableClose(
    closeOnCancel: () -> Unit,
    block: suspend CoroutineScope.() -> T
): T = coroutineScope {
    val finished = AtomicBoolean(false)
    val cancelWatcher = launch(cancelCloseDispatcher, start = CoroutineStart.UNDISPATCHED) {
        try {
            awaitCancellation()
        } finally {
            if (!finished.get()) {
                runCatching { closeOnCancel() }
            }
        }
    }
    try {
        val result = withContext(Dispatchers.IO) { block() }
        currentCoroutineContext().ensureActive()
        result
    } catch (t: Throwable) {
        currentCoroutineContext().ensureActive()
        throw t
    } finally {
        finished.set(true)
        cancelWatcher.cancel()
    }
}
