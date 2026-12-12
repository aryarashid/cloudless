package ai.cloudless.android.storage

import ai.cloudless.android.engine.WebSource
import ai.cloudless.android.models.AppearancePreference
import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.Conversation
import ai.cloudless.android.models.MessageRole
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.models.MobileModelDefinition
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

data class PersistedSettings(
    val appearance: AppearancePreference = AppearancePreference.SYSTEM,
    val storageLimitGB: Int? = 8,
    val webSearchEnabled: Boolean = false
)

data class StorageUsageSnapshot(
    val modelsBytes: Long,
    val historyBytes: Long,
    val cacheBytes: Long,
    val limitBytes: Long?,
    val freeDiskBytes: Long,
    val downloadBytes: Long = 0
) {
    val modelStorageBytes: Long get() = modelsBytes + downloadBytes
    val totalBytes: Long get() = modelStorageBytes + historyBytes + cacheBytes
}

class ChatStore(private val baseDir: File) {
    val modelsDir: File = File(baseDir, "models")
    val cacheDir: File = File(baseDir, "cache")
    val picturesDir: File = File(baseDir, "pictures")
    val downloadsDir: File = File(baseDir, "downloads")

    fun partialFile(model: MobileModelDefinition): File = File(downloadsDir, "${model.id}-${model.hfRevision}-${model.sha256}.download")
    fun removeObsoleteDownloads(models: List<MobileModelDefinition>) {
        val supported = models.map { partialFile(it).name }.toSet()
        downloadsDir.listFiles()?.filter { it.isFile && it.extension == "download" && it.name !in supported }?.forEach { it.delete() }
    }

    private val conversationsFile: File = File(baseDir, "conversations.json")
    private val settingsFile: File = File(baseDir, "settings.json")

    init {
        ensureDirs()
        // No downloads are active when the store starts after a previous process exits.
        modelsDir.listFiles()?.filter { it.isFile && it.name.endsWith(".part") }?.forEach { it.delete() }
    }

    private fun ensureDirs() {
        baseDir.mkdirs()
        modelsDir.mkdirs()
        cacheDir.mkdirs()
        picturesDir.mkdirs()
        downloadsDir.mkdirs()
    }

    fun loadConversations(): List<Conversation> {
        if (!conversationsFile.isFile) return emptyList()
        return runCatching {
            val arr = JSONArray(conversationsFile.readText())
            decodeConversations(arr)
        }.getOrElse {
            // An unreadable file would be overwritten by the next save. Keep it so history can be recovered.
            preserveCorruptFile(conversationsFile)
            emptyList()
        }
    }

    private fun decodeConversations(arr: JSONArray): List<Conversation> =
        buildList {
            for (i in 0 until arr.length()) {
                val obj = arr.optJSONObject(i) ?: continue
                val msgsArr = obj.optJSONArray("messages") ?: JSONArray()
                val msgs = buildList {
                    for (j in 0 until msgsArr.length()) {
                        val m = msgsArr.optJSONObject(j) ?: continue
                        // A reply saved before its first word, then cut off when the app was closed.
                        if (m.optString("role") != "USER" && m.optString("content").isEmpty() && m.optString("reasoning", "").isEmpty()) continue
                        add(
                            ChatMessage(
                                id = m.optString("id"),
                                role = if (m.optString("role") == "USER") MessageRole.USER else MessageRole.ASSISTANT,
                                content = m.optString("content"),
                                reasoning = m.optString("reasoning", ""),
                                thinkingSeconds = if (m.has("thinkingSeconds") && !m.isNull("thinkingSeconds")) m.optDouble("thinkingSeconds") else null,
                                modelLabel = m.optString("modelLabel", "").ifBlank { null },
                                tokensPerSecond = if (m.has("tokensPerSecond") && !m.isNull("tokensPerSecond")) m.optDouble("tokensPerSecond") else null,
                                createdAtMs = m.optLong("createdAtMs", System.currentTimeMillis()),
                                pictureFile = if (m.isNull("pictureFile")) null else m.optString("pictureFile").ifBlank { null },
                                webQuery = if (m.isNull("webQuery")) null else m.optString("webQuery").ifBlank { null },
                                sources = m.optJSONArray("sources")?.let { sources ->
                                    (0 until sources.length()).mapNotNull { index ->
                                        sources.optJSONObject(index)?.let { source ->
                                            WebSource(source.optString("title"), source.optString("url"), source.optString("snippet"))
                                        }
                                    }
                                }
                            )
                        )
                    }
                }
                add(
                    Conversation(
                        id = obj.optString("id"),
                        title = obj.optString("title", "New chat"),
                        messages = msgs,
                        createdAtMs = obj.optLong("createdAtMs", System.currentTimeMillis()),
                        updatedAtMs = obj.optLong("updatedAtMs", System.currentTimeMillis())
                    )
                )
            }
        }

    private fun preserveCorruptFile(file: File) {
        val backup = File(baseDir, "${file.nameWithoutExtension}.corrupt-${System.currentTimeMillis()}.json")
        if (!file.renameTo(backup)) runCatching { file.copyTo(backup, overwrite = false) }
    }

    private val pendingPictureRemoval = mutableSetOf<String>()

    fun saveConversations(conversations: List<Conversation>, removed: List<ChatMessage> = emptyList()) {
        removed.mapNotNullTo(pendingPictureRemoval) { it.pictureFile }
        ensureDirs()
        writeAtomic(conversationsFile, encodeConversations(conversations).toString())
        // A failed commit leaves the previous history and all its pictures usable until retry.
        if (pendingPictureRemoval.isNotEmpty()) {
            for (chat in conversations) {
                for (message in chat.messages) message.pictureFile?.let { pendingPictureRemoval.remove(it) }
            }
            pendingPictureRemoval.forEach { pictureFile(it)?.delete() }
            pendingPictureRemoval.clear()
        }
    }

    private fun encodeConversations(conversations: List<Conversation>): JSONArray {
        val arr = JSONArray()
        for (conv in conversations) {
            val msgs = JSONArray()
            for (m in conv.messages) {
                val mObj = JSONObject()
                    .put("id", m.id)
                    .put("role", m.role.name)
                    .put("content", m.content)
                    .put("reasoning", m.reasoning)
                    .put("createdAtMs", m.createdAtMs)
                if (m.thinkingSeconds != null) mObj.put("thinkingSeconds", m.thinkingSeconds)
                if (m.modelLabel != null) mObj.put("modelLabel", m.modelLabel)
                if (m.tokensPerSecond != null) mObj.put("tokensPerSecond", m.tokensPerSecond)
                if (m.webQuery != null) mObj.put("webQuery", m.webQuery)
                if (m.pictureFile != null) mObj.put("pictureFile", m.pictureFile)
                if (m.sources != null) mObj.put("sources", JSONArray().apply {
                    m.sources.forEach { source ->
                        put(JSONObject().put("title", source.title).put("url", source.url).put("snippet", source.snippet))
                    }
                })
                msgs.put(mObj)
            }
            arr.put(
                JSONObject()
                    .put("id", conv.id)
                    .put("title", conv.title)
                    .put("messages", msgs)
                    .put("createdAtMs", conv.createdAtMs)
                    .put("updatedAtMs", conv.updatedAtMs)
            )
        }
        return arr
    }

    fun exportArchive(conversations: List<Conversation>): ByteArray {
        val chats = encodeConversations(conversations)
        val pictures = JSONObject()
        var size = 0L
        for (i in 0 until chats.length()) {
            val chat = chats.getJSONObject(i)
            chat.put("createdAt", chat.remove("createdAtMs"))
            chat.put("updatedAt", chat.remove("updatedAtMs"))
            val messages = chat.getJSONArray("messages")
            for (j in 0 until messages.length()) {
                val message = messages.getJSONObject(j)
                message.put("createdAt", message.remove("createdAtMs"))
                message.put("role", message.getString("role").lowercase())
                if (!message.has("pictureFile")) continue
                val name = message.getString("pictureFile")
                if (pictures.has(name)) continue
                val file = requireNotNull(pictureFile(name)) { "The picture name is invalid." }
                size += file.length()
                require(size <= MAX_ARCHIVE_BYTES * 3L / 4) { ARCHIVE_LIMIT_MESSAGE }
                pictures.put(name, java.util.Base64.getEncoder().encodeToString(file.readBytes()))
            }
        }
        val data = JSONObject().put("format", "cloudless-chats").put("version", 1)
            .put("conversations", chats).put("pictures", pictures).toString().toByteArray()
        require(data.size <= MAX_ARCHIVE_BYTES) { ARCHIVE_LIMIT_MESSAGE }
        return data
    }

    fun restoreArchive(data: ByteArray, current: List<Conversation>): List<Conversation> {
        require(data.size <= MAX_ARCHIVE_BYTES) { ARCHIVE_LIMIT_MESSAGE }
        val archive = JSONObject(data.toString(Charsets.UTF_8))
        require(archive.getString("format") == "cloudless-chats" && archive.getInt("version") == 1) {
            "This file is not a supported Cloudless chat archive."
        }
        val chats = archive.getJSONArray("conversations")
        val images = archive.getJSONObject("pictures")
        val known = current.map { it.id.lowercase() }.toMutableSet()
        val toImport = JSONArray()
        val newFiles = mutableMapOf<String, File>()
        try {
            for (i in 0 until chats.length()) {
                val chat = chats.getJSONObject(i)
                val id = java.util.UUID.fromString(chat.getString("id")).toString()
                if (!known.add(id)) continue
                chat.put("id", id)
                chat.getString("title")
                chat.put("createdAtMs", chat.getLong("createdAt"))
                chat.put("updatedAtMs", chat.getLong("updatedAt"))
                val messages = chat.getJSONArray("messages")
                for (j in 0 until messages.length()) {
                    val m = messages.getJSONObject(j)
                    val role = m.getString("role")
                    require(role == "user" || role == "assistant") { "Invalid message role." }
                    m.put("role", role.uppercase())
                    m.getString("content")
                    m.put("id", java.util.UUID.fromString(m.getString("id")).toString())
                    m.put("createdAtMs", m.getLong("createdAt"))
                    m.optJSONArray("sources")?.let { sources ->
                        val safe = JSONArray()
                        for (index in 0 until sources.length()) {
                            val source = sources.getJSONObject(index)
                            if (runCatching { java.net.URI(source.getString("url")).scheme?.lowercase() }.getOrNull() in listOf("http", "https")) safe.put(source)
                        }
                        m.put("sources", safe)
                    }
                    if (m.isNull("pictureFile")) continue
                    val name = m.getString("pictureFile")
                    require(pictureFile(name) != null) { "Invalid picture name." }
                    val previous = newFiles[name]
                    if (previous != null) {
                        m.put("pictureFile", previous.name)
                        continue
                    }
                    val bytes = java.util.Base64.getDecoder().decode(images.getString(name))
                    require(bytes.isNotEmpty()) { "Invalid picture data." }
                    val ext = name.substringAfterLast('.', "png").takeIf { it.matches(Regex("[A-Za-z0-9]{1,5}")) } ?: "png"
                    val file = File(picturesDir, "${java.util.UUID.randomUUID()}.$ext")
                    newFiles[name] = file
                    file.writeBytes(bytes)
                    m.put("pictureFile", file.name)
                }
                toImport.put(chat)
            }
            val added = decodeConversations(toImport)
            if (added.isNotEmpty()) saveConversations(added + current)
            return added
        } catch (failure: Exception) {
            newFiles.values.forEach { it.delete() }
            throw failure
        }
    }

    fun loadSettings(): PersistedSettings {
        if (!settingsFile.isFile) return PersistedSettings()
        return runCatching {
            val obj = JSONObject(settingsFile.readText())
            PersistedSettings(
                appearance = AppearancePreference.fromStored(obj.optString("appearance")),
                storageLimitGB = if (obj.has("storageLimitGB") && !obj.isNull("storageLimitGB")) obj.optInt("storageLimitGB") else null,
                webSearchEnabled = obj.optBoolean("automaticWebSearch", false)
            )
        }.getOrDefault(PersistedSettings())
    }

    fun saveSettings(settings: PersistedSettings) {
        ensureDirs()
        val obj = JSONObject()
            .put("appearance", settings.appearance.name)
            .put("storageLimitGB", settings.storageLimitGB ?: JSONObject.NULL)
            .put("automaticWebSearch", settings.webSearchEnabled)
        writeAtomic(settingsFile, obj.toString())
    }

    fun search(conversations: List<Conversation>, query: String): List<Conversation> {
        val needle = query.trim().lowercase()
        if (needle.isEmpty()) return conversations
        return conversations.filter { conv ->
            conv.title.lowercase().contains(needle) ||
                conv.messages.any { it.content.lowercase().contains(needle) }
        }
    }

    fun modelFile(model: MobileModelDefinition): File = File(modelsDir, model.hfFile)

    /** The file for a picture a reply names. Only a plain name inside the pictures folder counts. */
    fun pictureFile(name: String): File? {
        if (name.isEmpty() || name.contains('/') || name.contains('\\') || name.startsWith(".")) return null
        return File(picturesDir, name)
    }

    fun isModelInstalled(model: MobileModelDefinition): Boolean {
        val f = modelFile(model)
        return f.isFile && f.length() > 0L
    }

    fun installedModelIds(): Set<String> =
        MobileCatalog.all.filter { isModelInstalled(it) }.map { it.id }.toSet()

    fun deleteModel(model: MobileModelDefinition) {
        val f = modelFile(model)
        if (f.exists()) f.delete()
    }

    fun clearCache(excludingNames: Set<String> = emptySet()) {
        cacheDir.listFiles()?.forEach { file ->
            if (!excludingNames.contains(file.name)) file.deleteRecursively()
        }
        // Also clear orphaned .part staging files in modelsDir that are not actively downloading.
        modelsDir.listFiles()?.forEach { file ->
            if (file.name.endsWith(".part") && !excludingNames.contains(file.name)) {
                file.delete()
            }
        }
    }

    fun storageUsage(limitGB: Int?): StorageUsageSnapshot {
        val modelFiles = modelsDir.listFiles().orEmpty().filter { it.isFile }
        val modelsBytes = modelFiles.filterNot { it.name.endsWith(".part") }.sumOf { it.length() }
        val stagingBytes = modelFiles.filter { it.name.endsWith(".part") }.sumOf { it.length() }
        val cacheBytes = dirSize(cacheDir) + stagingBytes
        val historyBytes = (if (conversationsFile.isFile) conversationsFile.length() else 0L) +
            (if (settingsFile.isFile) settingsFile.length() else 0L) +
            dirSize(picturesDir)
        val freeBytes = runCatching { baseDir.usableSpace }.getOrDefault(0L)
        val limitBytes = limitGB?.let { it.toLong() * 1_073_741_824L }
        return StorageUsageSnapshot(modelsBytes, historyBytes, cacheBytes, limitBytes, freeBytes, dirSize(downloadsDir))
    }

    private fun dirSize(dir: File): Long {
        if (!dir.exists()) return 0L
        return dir.walkTopDown().filter { it.isFile }.sumOf { it.length() }
    }

    private fun writeAtomic(target: File, content: String) {
        val tmp = File.createTempFile(target.name, ".tmp", target.parentFile)
        try {
            tmp.writeText(content)
            java.nio.file.Files.move(tmp.toPath(), target.toPath(),
                java.nio.file.StandardCopyOption.ATOMIC_MOVE, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
        } finally {
            tmp.delete()
        }
    }

    companion object {
        const val MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
        const val ARCHIVE_LIMIT_MESSAGE = "This archive exceeds 64 MB. Export individual chats to smaller files."

        fun makeTitle(firstPrompt: String): String {
            val cleaned = firstPrompt.replace('\n', ' ').trim()
            if (cleaned.isEmpty()) return "New chat"
            if (cleaned.length <= 44) return cleaned
            val slice = cleaned.substring(0, 44)
            val space = slice.lastIndexOf(' ')
            return (if (space > 8) slice.substring(0, space) else slice) + "…"
        }
    }
}
