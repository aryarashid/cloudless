package ai.cloudless.android

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import ai.cloudless.android.engine.WebSearchClient
import ai.cloudless.android.engine.WebSearchIntent
import ai.cloudless.android.engine.WebSearchPrompt
import ai.cloudless.android.engine.WebSource
import ai.cloudless.android.engine.phoneContextTokens
import ai.cloudless.android.engine.DownloadPhase
import ai.cloudless.android.engine.InferenceTurn
import ai.cloudless.android.engine.LlamaServerEngine
import ai.cloudless.android.engine.ModelDownloadProgress
import ai.cloudless.android.engine.ModelDownloader
import ai.cloudless.android.engine.PictureEngine
import ai.cloudless.android.engine.PicturePhase
import ai.cloudless.android.engine.pictureThreads
import ai.cloudless.android.models.ImageIntentDetector
import ai.cloudless.android.models.PictureCatalog
import ai.cloudless.android.models.PictureSupport
import ai.cloudless.android.models.AppearancePreference
import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.Conversation
import ai.cloudless.android.models.MessageRole
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.models.MobileModelDefinition
import ai.cloudless.android.models.ModelSelection
import ai.cloudless.android.models.PromptRouteDecision
import ai.cloudless.android.models.PromptRouter
import ai.cloudless.android.models.ThinkParser
import ai.cloudless.android.storage.ChatStore
import ai.cloudless.android.storage.PersistedSettings
import ai.cloudless.android.storage.StorageUsageSnapshot
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.io.File
import java.util.UUID
import kotlin.math.ceil

data class CloudlessUiState(
    val conversations: List<Conversation> = emptyList(),
    val activeConversationId: String? = null,
    val searchQuery: String = "",
    val composerText: String = "",
    val document: LocalDocument? = null,
    val listening: Boolean = false,
    val readingId: String? = null,
    val modelSelection: ModelSelection = ModelSelection.Auto,
    val installedModelIds: Set<String> = emptySet(),
    val activeDownloads: Map<String, ModelDownloadProgress> = emptyMap(),
    val pausedDownloads: Map<String, Long> = emptyMap(),
    val downloadErrors: Map<String, String> = emptyMap(),
    val isGenerating: Boolean = false,
    val searchingMessageId: String? = null,
    val activeError: String? = null,
    val historySaveFailed: Boolean = false,
    val settingsSaveFailed: Boolean = false,
    val settings: PersistedSettings = PersistedSettings(),
    val storageUsage: StorageUsageSnapshot = StorageUsageSnapshot(0, 0, 0, 8L * 1_073_741_824L, 0),
    val deviceRamGB: Int = 8,
    val localBinaryReady: Boolean = false,
    val showSettings: Boolean = false,
    /** Whether this phone can make pictures, and with which model. */
    val pictureSupport: PictureSupport = PictureSupport.Unavailable(""),
    val pictureModelInstalled: Boolean = false,
    /** The picture on its way, shown under its reply. */
    val pictureWork: PictureWork? = null
) {
    val activeConversation: Conversation?
        get() = conversations.firstOrNull { it.id == activeConversationId }

    val localDocumentChat: Boolean
        get() = document != null || activeConversation?.messages.orEmpty().any {
            it.role == MessageRole.USER && it.content.isLocalDocument()
        }

    val filteredConversations: List<Conversation>
        get() {
            val q = searchQuery.trim().lowercase()
            if (q.isEmpty()) return conversations
            return conversations.filter { conv ->
                conv.title.lowercase().contains(q) || conv.messages.any { it.content.lowercase().contains(q) }
            }
        }

    val recommendedModelIds: Set<String>
        get() = MobileCatalog.recommendedModelIds(deviceRamGB).toSet()

    val isReadyToChat: Boolean
        get() = installedModelIds.isNotEmpty()

    val statusCaption: String
        get() = when {
            installedModelIds.isEmpty() -> "Download a local model to begin"
            else -> {
                val n = installedModelIds.size
                "$n local ${if (n == 1) "model" else "models"} ready. Your chats stay on this device."
            }
        }
}

/** A picture on its way: the reply it belongs to and a short line about what is happening. */
data class PictureWork(val messageId: String, val status: String, val fraction: Float? = null)

class CloudlessViewModel(application: Application) : AndroidViewModel(application) {
    private val store = ChatStore(File(application.filesDir, "cloudless"))
    private val downloader = ModelDownloader(store)
    private val webSearch = WebSearchClient()
    private val engine = LlamaServerEngine(
        application.applicationInfo.nativeLibraryDir,
        File(application.filesDir, "cloudless/run")
    )
    private val pictureEngine = PictureEngine(application.applicationInfo.nativeLibraryDir)

    private val ramGB: Int = runCatching {
        val am = application.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val info = ActivityManager.MemoryInfo()
        am.getMemoryInfo(info)
        ramGbFromBytes(info.totalMem).coerceAtLeast(4)
    }.getOrDefault(8)

    /** Decided once: memory, processor and the bundled engine do not change while the app runs. */
    private val pictureSupport: PictureSupport = PictureCatalog.support(
        ramGB = ramGB,
        cpuFeatures = PictureCatalog.readCpuFeatures(),
        engineInstalled = pictureEngine.isInstalled()
    )

    private val _state: MutableStateFlow<CloudlessUiState>
    val state: StateFlow<CloudlessUiState>

    private val downloadJobs = java.util.concurrent.ConcurrentHashMap<String, Pair<String, Job>>()
    private val drafts = DraftBucket()
    private var generationJob: Job? = null
    @Volatile
    private var activeGenerationId: String? = null

    init {
        store.removeObsoleteDownloads(MobileCatalog.all + PictureCatalog.pocketStudio)
        val settings = store.loadSettings()
        val convs = store.loadConversations().sortedByDescending { it.updatedAtMs }
        _state = MutableStateFlow(
            CloudlessUiState(
                conversations = convs,
                activeConversationId = convs.firstOrNull()?.id,
                installedModelIds = store.installedModelIds(),
                settings = settings,
                pausedDownloads = partialDownloads(),
                storageUsage = store.storageUsage(settings.storageLimitGB),
                deviceRamGB = ramGB,
                localBinaryReady = engine.isLocalBinaryPresent(),
                pictureSupport = pictureSupport,
                pictureModelInstalled = store.isModelInstalled(PictureCatalog.pocketStudio)
            )
        )
        state = _state.asStateFlow()
    }

    private val speech by lazy { LocalSpeech(getApplication(), ::reportError) }

    fun reportError(message: String) { _state.update { it.copy(activeError = message) } }
    fun stopSpeech() = speech.stop()

    fun dictate() {
        stopSpeech()
        _state.update { it.copy(listening = true, activeError = null) }
        speech.listen({ text ->
            setComposerText(listOf(_state.value.composerText, text).filter { it.isNotBlank() }.joinToString(" "))
        }, { _state.update { it.copy(listening = false) } })
    }

    fun readReply(message: ChatMessage) {
        stopSpeech()
        _state.update { it.copy(readingId = message.id, activeError = null) }
        speech.read(message.content) { _state.update { it.copy(readingId = null) } }
    }

    fun attach(document: LocalDocument?) { _state.update { it.copy(document = document) } }

    override fun onCleared() {
        stopSpeech()
        super.onCleared()
        activeGenerationId = null
        generationJob?.cancel()
        downloadJobs.values.forEach { it.second.cancel() }
        downloadJobs.clear()
        // Run blocking process teardown on a dedicated daemon thread outside cancelled viewModelScope.
        Thread({ engine.stopBlocking() }, "cloudless-engine-shutdown").apply {
            isDaemon = true
            start()
        }
    }

    fun setComposerText(text: String) {
        drafts.save(_state.value.activeConversationId, text)
        _state.update { it.copy(composerText = text) }
    }

    fun setSearchQuery(query: String) {
        _state.update { it.copy(searchQuery = query) }
    }

    fun setModelSelection(selection: ModelSelection) {
        _state.update { it.copy(modelSelection = selection) }
    }

    fun exportArchive(uri: android.net.Uri, selectedId: String?, onDone: (String) -> Unit) {
        val current = _state.value.conversations
        val selected = if (selectedId == null) current else current.filter { it.id == selectedId }
        viewModelScope.launch {
            val result = runCatching {
                withContext(Dispatchers.IO) {
                    val bytes = store.exportArchive(selected)
                    val resolver = getApplication<Application>().contentResolver
                    requireNotNull(resolver.openOutputStream(uri, "wt")) { "Could not open the destination file." }.use { it.write(bytes) }
                }
            }
            onDone(result.exceptionOrNull()?.localizedMessage ?: if (result.isSuccess) "Chat archive saved." else "Could not export chats.")
        }
    }

    fun restoreArchive(uri: android.net.Uri, onDone: (String) -> Unit) {
        viewModelScope.launch {
            try {
                val bytes = withContext(Dispatchers.IO) {
                    val resolver = getApplication<Application>().contentResolver
                    requireNotNull(resolver.openInputStream(uri)).use { input ->
                        val out = java.io.ByteArrayOutputStream()
                        val buf = ByteArray(65536)
                        while (true) {
                            val count = input.read(buf)
                            if (count < 0) break
                            require(out.size() + count <= ChatStore.MAX_ARCHIVE_BYTES) { ChatStore.ARCHIVE_LIMIT_MESSAGE }
                            out.write(buf, 0, count)
                        }
                        out.toByteArray()
                    }
                }
                val state = _state.value
                check(!state.isGenerating) { "Wait for the current reply to finish before restoring chats." }
                val added = store.restoreArchive(bytes, state.conversations)
                if (added.isNotEmpty()) {
                    _state.update { it.copy(conversations = added + it.conversations, historySaveFailed = false, storageUsage = store.storageUsage(it.settings.storageLimitGB)) }
                    selectConversation(added.first().id)
                }
                onDone(when (added.size) {
                    0 -> "These chats are already on this device."
                    1 -> "Restored 1 chat."
                    else -> "Restored ${added.size} chats."
                })
            } catch (error: Exception) { onDone(error.localizedMessage ?: "Could not restore chats.") }
        }
    }

    fun setShowSettings(show: Boolean) {
        if (show) stopSpeech()
        _state.update { it.copy(showSettings = show) }
    }

    fun dismissError() {
        _state.update { it.copy(activeError = null) }
    }

    fun newChat() {
        stopSpeech()
        attach(null)
        drafts.save(_state.value.activeConversationId, _state.value.composerText)
        stopGeneration()
        _state.update {
            it.copy(
                activeConversationId = null,
                composerText = drafts.load(null),
                activeError = null
            )
        }
    }

    fun selectConversation(id: String) {
        stopSpeech()
        attach(null)
        drafts.save(_state.value.activeConversationId, _state.value.composerText)
        stopGeneration()
        _state.update {
            it.copy(
                activeConversationId = id,
                composerText = drafts.load(id),
                activeError = null
            )
        }
    }

    private fun saveHistory(conversations: List<Conversation>, removed: List<ChatMessage> = emptyList()) {
        val result = runCatching { store.saveConversations(conversations, removed) }
        _state.update { it.copy(historySaveFailed = result.isFailure) }
    }

    fun retryHistorySave() {
        saveHistory(_state.value.conversations)
    }

    fun deleteConversation(id: String) {
        val deletingActive = _state.value.activeConversationId == id
        if (deletingActive) { stopSpeech(); attach(null); stopGeneration() }
        drafts.clear(id)
        val removed = _state.value.conversations.firstOrNull { it.id == id }
        val updated = _state.value.conversations.filterNot { it.id == id }
        saveHistory(updated, removed?.messages.orEmpty())
        _state.update {
            it.copy(
                conversations = updated,
                activeConversationId = if (deletingActive) null else it.activeConversationId,
                composerText = if (deletingActive) drafts.load(null) else it.composerText,
                storageUsage = store.storageUsage(it.settings.storageLimitGB)
            )
        }
    }

    fun setWebSearchEnabled(enabled: Boolean) = updateSettings { it.copy(webSearchEnabled = enabled) }

    fun retrySettingsSave() = updateSettings { it }

    fun setAppearance(pref: AppearancePreference) = updateSettings { it.copy(appearance = pref) }
    fun setStorageLimit(gb: Int?) = updateSettings { it.copy(storageLimitGB = gb) }

    private fun updateSettings(transform: (PersistedSettings) -> PersistedSettings) {
        val next = transform(_state.value.settings)
        val saved = runCatching { store.saveSettings(next) }.isSuccess
        _state.update {
            it.copy(settings = next, settingsSaveFailed = !saved, storageUsage = store.storageUsage(next.storageLimitGB))
        }
    }

    fun clearCache() {
        downloader.clearCacheSafely()
        _state.update { it.copy(storageUsage = store.storageUsage(it.settings.storageLimitGB)) }
    }

    private fun partialDownloads(): Map<String, Long> =
        (MobileCatalog.all + PictureCatalog.pocketStudio).mapNotNull { model ->
            val bytes = store.partialFile(model).length()
            if (bytes > 0) model.id to bytes else null
        }.toMap()

    fun discardDownload(model: MobileModelDefinition) {
        runCatching { downloader.discardPartial(model) }.fold(
            onSuccess = { _state.update { s -> s.copy(pausedDownloads = partialDownloads(), downloadErrors = s.downloadErrors - model.id,
                storageUsage = store.storageUsage(s.settings.storageLimitGB)) } },
            onFailure = { err -> _state.update { s -> s.copy(downloadErrors = s.downloadErrors + (model.id to (err.message ?: "Delete failed."))) } }
        )
    }

    fun startDownload(model: MobileModelDefinition) {
        if (downloadJobs.containsKey(model.id)) return
        val attemptId = UUID.randomUUID().toString()
        _state.update {
            it.copy(
                downloadErrors = it.downloadErrors - model.id,
                activeDownloads = it.activeDownloads + (
                    model.id to ModelDownloadProgress(model.id, store.partialFile(model).length(), model.sizeBytes, 0.0, DownloadPhase.DOWNLOADING)
                )
            )
        }
        val job = viewModelScope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            try {
                downloader.download(model, storageLimitGB = _state.value.settings.storageLimitGB) { progress ->
                    if (downloadJobs[model.id]?.first == attemptId) {
                        _state.update { s -> s.copy(activeDownloads = s.activeDownloads + (model.id to progress)) }
                    }
                }
            } catch (_: CancellationException) {
                // The partial file stays available to resume.
            } catch (e: Throwable) {
                if (downloadJobs[model.id]?.first == attemptId) {
                    _state.update { s ->
                        s.copy(downloadErrors = s.downloadErrors + (model.id to (e.message ?: "Download failed.")))
                    }
                }
            } finally {
                if (downloadJobs[model.id]?.first == attemptId) {
                    downloadJobs.remove(model.id)
                    _state.update { s ->
                        s.copy(
                            activeDownloads = s.activeDownloads - model.id,
                            installedModelIds = store.installedModelIds(),
                            pausedDownloads = partialDownloads(),
                            pictureModelInstalled = store.isModelInstalled(PictureCatalog.pocketStudio),
                            storageUsage = store.storageUsage(s.settings.storageLimitGB)
                        )
                    }
                }
            }
        }
        downloadJobs[model.id] = attemptId to job
        job.start()
    }

    fun cancelDownload(model: MobileModelDefinition) {
        downloadJobs[model.id]?.second?.cancel()
    }

    fun deleteModel(model: MobileModelDefinition) {
        viewModelScope.launch {
            engine.stop()
            store.deleteModel(model)
            _state.update { s ->
                val nextSel = if (s.modelSelection is ModelSelection.Specific && s.modelSelection.modelId == model.id) {
                    ModelSelection.Auto
                } else s.modelSelection
                s.copy(
                    modelSelection = nextSel,
                    installedModelIds = store.installedModelIds(),
                    storageUsage = store.storageUsage(s.settings.storageLimitGB)
                )
            }
        }
    }

    fun stopGeneration() {
        activeGenerationId = null
        generationJob?.cancel()
        generationJob = null
        _state.update { it.copy(isGenerating = false, searchingMessageId = null, pictureWork = null) }
    }

    fun regenerateLastReply() {
        val cur = _state.value
        if (cur.isGenerating) return
        val conv = cur.activeConversation ?: return
        val lastUser = conv.messages.lastOrNull { it.role == MessageRole.USER } ?: return
        // Check readiness BEFORE removing or persisting the previous turn. A picture needs no chat model.
        if (!cur.isReadyToChat && (lastUser.content.isLocalDocument() || !ImageIntentDetector.detect(lastUser.content).isImageRequest)) {
            _state.update { it.copy(showSettings = true) }
            return
        }
        val trimmedMsgs = conv.messages.toMutableList()
        val removed = trimmedMsgs.lastOrNull()?.takeIf { it.role == MessageRole.ASSISTANT }
        if (removed != null) trimmedMsgs.removeAt(trimmedMsgs.lastIndex)
        if (trimmedMsgs.lastOrNull()?.id == lastUser.id) trimmedMsgs.removeAt(trimmedMsgs.lastIndex)
        val updated = cur.conversations.map { if (it.id == conv.id) it.copy(messages = trimmedMsgs) else it }
        saveHistory(updated, listOfNotNull(removed))
        _state.update { it.copy(conversations = updated) }
        sendPrompt(lastUser.content)
    }

    fun sendPrompt(overrideText: String? = null, searchOnce: String? = null) {
        val cur = _state.value
        val question = (overrideText ?: cur.composerText).trim()
        val document = if (overrideText == null) cur.document else null
        val text = document?.message(question.ifBlank { "Summarize this excerpt." }) ?: question
        if (text.isEmpty() || cur.isGenerating) return
        stopSpeech()
        val picture = ImageIntentDetector.detect(question)
        if (!text.isLocalDocument() && picture.isImageRequest && searchOnce == null) {
            sendPictureRequest(text, picture.imagePrompt, overrideText)
            return
        }
        if (!cur.isReadyToChat) {
            _state.update { it.copy(showSettings = true) }
            return
        }

        val now = System.currentTimeMillis()
        val existing = cur.activeConversation
        val convId = existing?.id ?: UUID.randomUUID().toString()
        val previousUserPrompt = WebSearchIntent.lastTopic(existing?.messages.orEmpty().filter { it.role == MessageRole.USER }.map { it.content })
        val webQuery = when {
            cur.localDocumentChat || text.isLocalDocument() -> null
            searchOnce != null -> searchOnce
            cur.settings.webSearchEnabled -> WebSearchIntent.query(text, previousUserPrompt)
            else -> null
        }
        val decision = PromptRouter.classify(if (text.isLocalDocument()) "Summarize the document" else text)
        val chosen = resolveModel(decision, cur) ?: run {
            _state.update { it.copy(showSettings = true) }
            return
        }
        val assistantId = UUID.randomUUID().toString()
        val generationId = UUID.randomUUID().toString()

        val userMsg = ChatMessage(role = MessageRole.USER, content = text, createdAtMs = now)
        val assistantMsg = ChatMessage(
            id = assistantId,
            role = MessageRole.ASSISTANT,
            content = "",
            modelLabel = chosen.shortName,
            webQuery = webQuery,
            createdAtMs = now
        )

        val newTitle = ChatStore.makeTitle(if (text.isLocalDocument()) text.documentLabel() else text)
        val nextConvs = if (existing != null) {
            cur.conversations.map { c ->
                if (c.id == convId) {
                    val title = if (c.messages.isEmpty()) newTitle else c.title
                    c.copy(title = title, messages = c.messages + userMsg + assistantMsg, updatedAtMs = now)
                } else c
            }
        } else {
            listOf(
                Conversation(
                    id = convId,
                    title = newTitle,
                    messages = listOf(userMsg, assistantMsg),
                    createdAtMs = now,
                    updatedAtMs = now
                )
            ) + cur.conversations
        }
        saveHistory(nextConvs)

        val turns = inferenceHistory((existing?.messages ?: emptyList()) + userMsg)
        val contextTokens = phoneContextTokens(chosen, ramGB)

        activeGenerationId = generationId
        val composerText = composerTextAfterSend(drafts, cur.activeConversationId, convId, cur.composerText, overrideText)
        _state.update {
            it.copy(
                conversations = nextConvs,
                activeConversationId = convId,
                composerText = composerText,
                document = if (overrideText == null) null else it.document,
                isGenerating = true,
                searchingMessageId = if (webQuery != null) assistantId else null,
                activeError = null
            )
        }

        generationJob = viewModelScope.launch {
            val rawBuffer = StringBuilder()
            val sepReasoning = StringBuilder()
            var thinkingDoneAtMs: Long? = null

            try {
                val web = if (webQuery == null) PhoneWebContext.None else {
                    val result = try {
                        val sources = webSearch.search(webQuery)
                        if (sources.isEmpty()) PhoneWebContext.NoResults(webQuery)
                        else PhoneWebContext.Results(webQuery, sources, webSearch.readPages(sources))
                    } catch (e: CancellationException) {
                        throw e
                    } catch (_: Exception) {
                        PhoneWebContext.Failed(webQuery)
                    }
                    currentCoroutineContext().ensureActive()
                    if (activeGenerationId != generationId) return@launch
                    _state.update { state ->
                        state.copy(
                            searchingMessageId = if (state.searchingMessageId == assistantId) null else state.searchingMessageId,
                            conversations = state.conversations.map { conversation ->
                                if (conversation.id != convId) conversation else conversation.copy(
                                    messages = conversation.messages.map { message ->
                                        if (message.id != assistantId) message else message.copy(
                                            sources = (result as? PhoneWebContext.Results)?.sources ?: emptyList()
                                        )
                                    }
                                )
                            }
                        )
                    }
                    result
                }
                currentCoroutineContext().ensureActive()
                if (activeGenerationId != generationId) return@launch
                val systemPrompt = buildPhoneSystemPrompt(decision, web, contextTokens, picturesAvailable = pictureSupport is PictureSupport.Available)
                val startedMs = System.currentTimeMillis()
                val onChunk: (ai.cloudless.android.engine.InferenceChunk) -> Unit = { chunk ->
                    if (activeGenerationId == generationId) {
                        if (chunk.reasoningDelta.isNotEmpty()) sepReasoning.append(chunk.reasoningDelta)
                        if (chunk.textDelta.isNotEmpty()) rawBuffer.append(chunk.textDelta)
                        val parsed = ThinkParser.parse(rawBuffer.toString())
                        val reasoning = if (sepReasoning.isNotEmpty()) sepReasoning.toString() else parsed.reasoning
                        if (reasoning.isNotEmpty() && !parsed.isThinking && parsed.content.isNotEmpty() && thinkingDoneAtMs == null) {
                            thinkingDoneAtMs = System.currentTimeMillis()
                        }
                        val thinkSec = if (reasoning.isEmpty()) null else ((thinkingDoneAtMs ?: System.currentTimeMillis()) - startedMs) / 1000.0
                        updateAssistantMessage(convId, assistantId, parsed.content, reasoning, thinkSec, chunk.tokensPerSecond)
                    }
                }

                engine.streamLocal(
                    modelDef = chosen,
                    modelFile = store.modelFile(chosen),
                    ramGB = ramGB,
                    turns = turns,
                    systemPrompt = systemPrompt,
                    enableThinking = decision.enableThinking,
                    onChunk = onChunk
                )
            } catch (_: CancellationException) {
                // Stopped by user.
            } catch (e: Throwable) {
                if (activeGenerationId == generationId) {
                    _state.update { s ->
                        s.copy(activeError = e.message ?: "Generation failed.")
                    }
                }
            } finally {
                if (activeGenerationId == generationId && _state.value.activeError == null) {
                    val reply = _state.value.conversations.firstOrNull { it.id == convId }
                        ?.messages?.firstOrNull { it.id == assistantId }
                    if (reply != null && reply.content.isEmpty() && reply.reasoning.isNotEmpty()) {
                        _state.update { it.copy(activeError = THINKING_ONLY_ERROR) }
                    }
                }
                _state.update { s ->
                    s.copy(conversations = s.conversations.map { c ->
                        if (c.id == convId) c.copy(messages = dropEmptyAssistantMessage(c.messages, assistantId)) else c
                    })
                }
                saveHistory(_state.value.conversations)
                if (activeGenerationId == generationId) {
                    activeGenerationId = null
                    generationJob = null
                    _state.update { s ->
                        s.copy(
                            isGenerating = false,
                            searchingMessageId = null,
                            storageUsage = store.storageUsage(s.settings.storageLimitGB)
                        )
                    }
                }
            }
        }
    }

    /**
     * Answers a picture request with a picture made on this phone. The phone's memory and processor
     * decide whether it can; the picture model downloads the first time, and the chat model is
     * unloaded first so the two never compete for memory.
     */
    private fun sendPictureRequest(text: String, prompt: String, overrideText: String?) {
        val cur = _state.value
        val now = System.currentTimeMillis()
        val existing = cur.activeConversation
        val convId = existing?.id ?: UUID.randomUUID().toString()
        val assistantId = UUID.randomUUID().toString()
        val generationId = UUID.randomUUID().toString()
        val support = pictureSupport
        val model = (support as? PictureSupport.Available)?.model

        val userMsg = ChatMessage(role = MessageRole.USER, content = text, createdAtMs = now)
        val assistantMsg = ChatMessage(
            id = assistantId,
            role = MessageRole.ASSISTANT,
            content = "",
            modelLabel = model?.shortName,
            createdAtMs = now
        )
        val nextConvs = appendTurn(cur, existing, convId, text, userMsg, assistantMsg, now)
        saveHistory(nextConvs)

        activeGenerationId = generationId
        val composerText = composerTextAfterSend(drafts, cur.activeConversationId, convId, cur.composerText, overrideText)
        _state.update {
            it.copy(
                conversations = nextConvs,
                activeConversationId = convId,
                composerText = composerText,
                isGenerating = true,
                searchingMessageId = null,
                activeError = null,
                pictureWork = if (model != null) PictureWork(assistantId, "Getting ready to draw…") else null
            )
        }

        generationJob = viewModelScope.launch {
            try {
                if (model == null) {
                    val reason = (support as PictureSupport.Unavailable).reason
                    updateAssistantPicture(convId, assistantId, reason, null)
                    return@launch
                }
                ensurePictureModel(model, assistantId, generationId)
                currentCoroutineContext().ensureActive()
                if (activeGenerationId != generationId) return@launch

                setPictureWork(generationId, PictureWork(assistantId, "Getting ready to draw…"))
                // Phones share one pool of memory, so the chat model makes room for the picture.
                engine.stop()
                val output = File(store.picturesDir, "$assistantId.png")
                val cores = Runtime.getRuntime().availableProcessors()
                try {
                    pictureEngine.generate(store.modelFile(model), prompt, output, pictureThreads(cores)) { phase ->
                        val status = when (phase) {
                            PicturePhase.LOADING -> "Getting ready to draw…"
                            PicturePhase.DRAWING -> "Drawing “$prompt”…"
                            PicturePhase.FINISHING -> "Adding the last details…"
                        }
                        setPictureWork(generationId, PictureWork(assistantId, status))
                    }
                } catch (e: CancellationException) {
                    // A stop just after the engine finished still leaves no picture behind.
                    output.delete()
                    throw e
                }
                if (activeGenerationId != generationId) {
                    output.delete()
                    return@launch
                }
                updateAssistantPicture(convId, assistantId, PictureCatalog.caption(prompt), output.name)
            } catch (_: CancellationException) {
                // Stopped by the person.
            } catch (e: Throwable) {
                if (activeGenerationId == generationId) {
                    _state.update { s -> s.copy(activeError = e.message ?: "The picture couldn't be made.") }
                }
            } finally {
                _state.update { s ->
                    s.copy(
                        conversations = s.conversations.map { c ->
                            if (c.id == convId) c.copy(messages = dropEmptyAssistantMessage(c.messages, assistantId)) else c
                        },
                        pictureWork = if (s.pictureWork?.messageId == assistantId) null else s.pictureWork
                    )
                }
                saveHistory(_state.value.conversations)
                if (activeGenerationId == generationId) {
                    activeGenerationId = null
                    generationJob = null
                    _state.update { s ->
                        s.copy(
                            isGenerating = false,
                            pausedDownloads = partialDownloads(),
                            pictureModelInstalled = store.isModelInstalled(PictureCatalog.pocketStudio),
                            storageUsage = store.storageUsage(s.settings.storageLimitGB)
                        )
                    }
                }
            }
        }
    }

    /** Downloads the picture model the first time a picture is asked for, showing progress under the reply. */
    private suspend fun ensurePictureModel(model: MobileModelDefinition, messageId: String, generationId: String) {
        // A download started from Settings finishes first.
        downloadJobs[model.id]?.second?.join()
        if (store.isModelInstalled(model)) return
        setPictureWork(generationId, PictureWork(messageId, "Downloading ${model.displayName} (${model.formattedSize}, once)…", 0f))
        downloader.download(model, storageLimitGB = _state.value.settings.storageLimitGB) { progress ->
            val status = when (progress.phase) {
                DownloadPhase.DOWNLOADING ->
                    "Downloading ${model.displayName}, ${ai.cloudless.android.models.formatBytes(progress.receivedBytes)} of ${model.formattedSize} (once)…"
                DownloadPhase.VERIFYING -> "Checking ${model.displayName}…"
            }
            setPictureWork(generationId, PictureWork(messageId, status, progress.fraction))
        }
        _state.update { s ->
            s.copy(pictureModelInstalled = true, storageUsage = store.storageUsage(s.settings.storageLimitGB))
        }
    }

    private fun setPictureWork(generationId: String, work: PictureWork) {
        if (activeGenerationId != generationId) return
        _state.update { it.copy(pictureWork = work) }
    }

    private fun updateAssistantPicture(convId: String, msgId: String, content: String, pictureFile: String?) {
        _state.update { s ->
            s.copy(conversations = s.conversations.map { c ->
                if (c.id != convId) c else c.copy(
                    updatedAtMs = System.currentTimeMillis(),
                    messages = c.messages.map { m ->
                        if (m.id != msgId) m else m.copy(content = content, pictureFile = pictureFile)
                    }
                )
            })
        }
    }

    /** Removes the downloaded picture model. The pictures already made stay in their chats. */
    fun deletePictureModel() {
        if (_state.value.pictureWork != null) return
        store.deleteModel(PictureCatalog.pocketStudio)
        _state.update { s ->
            s.copy(pictureModelInstalled = false, storageUsage = store.storageUsage(s.settings.storageLimitGB))
        }
    }

    /**
     * Copies a reply's picture into the phone's Pictures/Cloudless album. Android 10 and later need no
     * storage permission for files an app adds itself. Returns true when the copy was saved.
     */
    suspend fun savePictureToPhotos(message: ChatMessage): Boolean = withContext(Dispatchers.IO) {
        val source = pictureFile(message) ?: return@withContext false
        val resolver = getApplication<Application>().contentResolver
        val values = android.content.ContentValues().apply {
            put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, "Cloudless ${message.id.take(8)}.png")
            put(android.provider.MediaStore.Images.Media.MIME_TYPE, "image/png")
            put(android.provider.MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Cloudless")
            put(android.provider.MediaStore.Images.Media.IS_PENDING, 1)
        }
        val uri = runCatching { resolver.insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) }
            .getOrNull() ?: return@withContext false
        try {
            resolver.openOutputStream(uri)?.use { out -> source.inputStream().use { it.copyTo(out) } }
                ?: throw java.io.IOException("No output stream")
            values.clear()
            values.put(android.provider.MediaStore.Images.Media.IS_PENDING, 0)
            resolver.update(uri, values, null, null)
            true
        } catch (_: Exception) {
            resolver.delete(uri, null, null)
            false
        }
    }

    /** The file behind a reply's picture, when it is still on the phone. */
    fun pictureFile(message: ChatMessage): File? =
        message.pictureFile?.let { store.pictureFile(it) }?.takeIf { it.isFile }

    private fun appendTurn(
        cur: CloudlessUiState,
        existing: Conversation?,
        convId: String,
        text: String,
        userMsg: ChatMessage,
        assistantMsg: ChatMessage,
        now: Long
    ): List<Conversation> = if (existing != null) {
        cur.conversations.map { c ->
            if (c.id == convId) {
                val title = if (c.messages.isEmpty()) ChatStore.makeTitle(text) else c.title
                c.copy(title = title, messages = c.messages + userMsg + assistantMsg, updatedAtMs = now)
            } else c
        }
    } else {
        listOf(
            Conversation(
                id = convId,
                title = ChatStore.makeTitle(text),
                messages = listOf(userMsg, assistantMsg),
                createdAtMs = now,
                updatedAtMs = now
            )
        ) + cur.conversations
    }

    private fun resolveModel(decision: PromptRouteDecision, state: CloudlessUiState): MobileModelDefinition? =
        when (val sel = state.modelSelection) {
            ModelSelection.Auto -> PromptRouter.pickInstalledModel(decision, state.installedModelIds)
            is ModelSelection.Specific -> {
                if (state.installedModelIds.contains(sel.modelId)) MobileCatalog.model(sel.modelId)
                else PromptRouter.pickInstalledModel(decision, state.installedModelIds)
            }
        }

    private fun updateAssistantMessage(
        convId: String,
        msgId: String,
        content: String,
        reasoning: String,
        thinkingSec: Double?,
        tps: Double?
    ) {
        _state.update { s ->
            val updated = s.conversations.map { c ->
                if (c.id != convId) c
                else c.copy(
                    updatedAtMs = System.currentTimeMillis(),
                    messages = c.messages.map { m ->
                        if (m.id != msgId) m
                        else m.copy(
                            content = content,
                            reasoning = reasoning,
                            thinkingSeconds = thinkingSec ?: m.thinkingSeconds,
                            tokensPerSecond = tps ?: m.tokensPerSecond
                        )
                    }
                )
            }
            s.copy(conversations = updated)
        }
    }
}

internal class DraftBucket {
    private val map = mutableMapOf<String, String>()
    private fun key(conversationId: String?): String = conversationId ?: "__new__"

    fun load(conversationId: String?): String = map[key(conversationId)] ?: ""

    fun save(conversationId: String?, text: String) {
        val k = key(conversationId)
        if (text.isEmpty()) map.remove(k) else map[k] = text
    }

    fun clear(conversationId: String?) {
        map.remove(key(conversationId))
    }
}

/**
 * What the composer holds once a prompt is on its way. It is cleared only when its own text was
 * sent. Text typed before Regenerate or a starter prompt stays, filed under the chat it is now in.
 */
internal fun composerTextAfterSend(
    drafts: DraftBucket,
    previousConversationId: String?,
    conversationId: String,
    composerText: String,
    overrideText: String?
): String {
    val kept = if (overrideText == null) "" else composerText
    drafts.clear(previousConversationId)
    drafts.save(conversationId, kept)
    return kept
}

internal fun ramGbFromBytes(bytes: Long): Int = ceil(bytes / 1_073_741_824.0).toInt()

internal fun dropEmptyAssistantMessage(messages: List<ChatMessage>, messageId: String): List<ChatMessage> =
    messages.filterNot { it.id == messageId && it.role == MessageRole.ASSISTANT && it.content.isEmpty() && it.reasoning.isEmpty() }

// Matches iOS: only completed answer text is passed back to the model.
internal fun inferenceHistory(messages: List<ChatMessage>): List<InferenceTurn> =
    messages.filter { it.role == MessageRole.USER || it.content.isNotEmpty() }
        .map { InferenceTurn(if (it.role == MessageRole.USER) "user" else "assistant", it.content) }

internal const val THINKING_ONLY_ERROR = "The reply ran out of room while thinking. Tap Regenerate to try again."

internal sealed interface PhoneWebContext {
    data object None : PhoneWebContext
    data class Results(val query: String, val sources: List<WebSource>, val pages: Map<String, List<String>> = emptyMap()) : PhoneWebContext
    data class NoResults(val query: String) : PhoneWebContext
    data class Failed(val query: String) : PhoneWebContext
}

/** The same instructions and results budget as the iOS phone prompt. */
internal fun buildPhoneSystemPrompt(
    decision: PromptRouteDecision,
    web: PhoneWebContext,
    contextTokens: Int,
    now: LocalDate = LocalDate.now(),
    picturesAvailable: Boolean? = null
): String {
    var base = "You are Cloudless, a helpful, concise AI assistant running locally on the user's device. Answer directly in clear prose without filler. ${WebSearchPrompt.todayLine(now)}"
    base += picturePromptLine(picturesAvailable)
    if (decision.wantsChart) {
        base += "\nWhen the user asks for a chart or graph, include a fenced ```cloudless-chart block containing valid JSON with keys:\n" +
            """{"type":"line"|"area"|"bar"|"donut"|"kpi","title":"...","subtitle":"...","unit":"...","labels":["Q1","Q2"],"series":[{"name":"Series","values":[10,20]}],"takeaway":"One concise sentence."}"""
    }
    base += when (web) {
        PhoneWebContext.None -> ""
        is PhoneWebContext.Results -> "\n\nYou searched the web for this question just now. Answer from the search results below and name the sites you used. Copy each name, day and time exactly as the results write it, for example \"Saturday at 11:00 AM\", and list each item once. If the results do not fully answer it, say what they do show. Do not say you cannot browse the web or lack real-time access.\n\n" +
            WebSearchPrompt.resultsBlock(web.query, web.sources, web.pages, WebSearchPrompt.byteBudget(contextTokens))
        is PhoneWebContext.NoResults -> "\n\nYou searched the web for \"${web.query}\" just now and found nothing. Say so in one sentence, then answer from what you know and note that it may be out of date."
        is PhoneWebContext.Failed -> "\n\nA web search for this question failed just now, perhaps because the device is offline. Say in one sentence that you could not search the web, then answer from what you know and note that it may be out of date."
    }
    return base
}

/** What the chat model is told about pictures, so it neither offers code instead nor promises one it can't make. */
internal fun picturePromptLine(picturesAvailable: Boolean?): String = when (picturesAvailable) {
    true -> " Cloudless also makes pictures on this phone: when someone asks for one in words such as \"draw a cat\" or \"make an image of a beach\", the app draws it. Never offer code, ASCII art or a written description in place of a picture."
    false -> " This phone can't make pictures. If asked for one, say so in one sentence and mention that Cloudless on a Mac or PC can make them."
    null -> ""
}
