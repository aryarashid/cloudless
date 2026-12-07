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
    val modelSelection: ModelSelection = ModelSelection.Auto,
    val installedModelIds: Set<String> = emptySet(),
    val activeDownloads: Map<String, ModelDownloadProgress> = emptyMap(),
    val downloadErrors: Map<String, String> = emptyMap(),
    val isGenerating: Boolean = false,
    val searchingMessageId: String? = null,
    val activeError: String? = null,
    val settings: PersistedSettings = PersistedSettings(),
    val storageUsage: StorageUsageSnapshot = StorageUsageSnapshot(0, 0, 0, 8L * 1_073_741_824L, 0),
    val deviceRamGB: Int = 8,
    val localBinaryReady: Boolean = false,
    val showSettings: Boolean = false
) {
    val activeConversation: Conversation?
        get() = conversations.firstOrNull { it.id == activeConversationId }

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

class CloudlessViewModel(application: Application) : AndroidViewModel(application) {
    private val store = ChatStore(File(application.filesDir, "cloudless"))
    private val downloader = ModelDownloader(store)
    private val webSearch = WebSearchClient()
    private val engine = LlamaServerEngine(
        application.applicationInfo.nativeLibraryDir,
        File(application.filesDir, "cloudless/run")
    )

    private val ramGB: Int = runCatching {
        val am = application.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val info = ActivityManager.MemoryInfo()
        am.getMemoryInfo(info)
        ramGbFromBytes(info.totalMem).coerceAtLeast(4)
    }.getOrDefault(8)

    private val _state: MutableStateFlow<CloudlessUiState>
    val state: StateFlow<CloudlessUiState>

    private val downloadJobs = mutableMapOf<String, Pair<String, Job>>()
    private val drafts = DraftBucket()
    private var generationJob: Job? = null
    private var activeGenerationId: String? = null

    init {
        val settings = store.loadSettings()
        val convs = store.loadConversations().sortedByDescending { it.updatedAtMs }
        _state = MutableStateFlow(
            CloudlessUiState(
                conversations = convs,
                activeConversationId = convs.firstOrNull()?.id,
                installedModelIds = store.installedModelIds(),
                settings = settings,
                storageUsage = store.storageUsage(settings.storageLimitGB),
                deviceRamGB = ramGB,
                localBinaryReady = engine.isLocalBinaryPresent()
            )
        )
        state = _state.asStateFlow()
    }

    override fun onCleared() {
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

    fun setShowSettings(show: Boolean) {
        _state.update { it.copy(showSettings = show) }
    }

    fun dismissError() {
        _state.update { it.copy(activeError = null) }
    }

    fun newChat() {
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

    fun deleteConversation(id: String) {
        val deletingActive = _state.value.activeConversationId == id
        if (deletingActive) stopGeneration()
        drafts.clear(id)
        val updated = _state.value.conversations.filterNot { it.id == id }
        store.saveConversations(updated)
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

    fun setAppearance(pref: AppearancePreference) = updateSettings { it.copy(appearance = pref) }
    fun setStorageLimit(gb: Int?) = updateSettings { it.copy(storageLimitGB = gb) }

    private fun updateSettings(transform: (PersistedSettings) -> PersistedSettings) {
        val next = transform(_state.value.settings)
        store.saveSettings(next)
        _state.update {
            it.copy(settings = next, storageUsage = store.storageUsage(next.storageLimitGB))
        }
    }

    fun clearCache() {
        downloader.clearCacheSafely()
        _state.update { it.copy(storageUsage = store.storageUsage(it.settings.storageLimitGB)) }
    }

    fun startDownload(model: MobileModelDefinition) {
        if (downloadJobs.containsKey(model.id)) return
        val attemptId = UUID.randomUUID().toString()
        _state.update {
            it.copy(
                downloadErrors = it.downloadErrors - model.id,
                activeDownloads = it.activeDownloads + (
                    model.id to ModelDownloadProgress(model.id, 0L, model.sizeBytes, 0.0, DownloadPhase.DOWNLOADING)
                )
            )
        }
        val job = viewModelScope.launch {
            try {
                downloader.download(model, attemptId = attemptId, storageLimitGB = _state.value.settings.storageLimitGB) { progress ->
                    if (downloadJobs[model.id]?.first == attemptId) {
                        _state.update { s -> s.copy(activeDownloads = s.activeDownloads + (model.id to progress)) }
                    }
                }
                if (downloadJobs[model.id]?.first == attemptId) {
                    _state.update { s ->
                        s.copy(
                            activeDownloads = s.activeDownloads - model.id,
                            installedModelIds = store.installedModelIds(),
                            storageUsage = store.storageUsage(s.settings.storageLimitGB)
                        )
                    }
                }
            } catch (_: CancellationException) {
                if (downloadJobs[model.id]?.first == attemptId) {
                    _state.update { s -> s.copy(activeDownloads = s.activeDownloads - model.id) }
                }
            } catch (e: Throwable) {
                if (downloadJobs[model.id]?.first == attemptId) {
                    _state.update { s ->
                        s.copy(
                            activeDownloads = s.activeDownloads - model.id,
                            downloadErrors = s.downloadErrors + (model.id to (e.message ?: "Download failed.")),
                            storageUsage = store.storageUsage(s.settings.storageLimitGB)
                        )
                    }
                }
            } finally {
                if (downloadJobs[model.id]?.first == attemptId) {
                    downloadJobs.remove(model.id)
                }
            }
        }
        downloadJobs[model.id] = attemptId to job
    }

    fun cancelDownload(model: MobileModelDefinition) {
        downloadJobs.remove(model.id)?.second?.cancel()
        _state.update { it.copy(activeDownloads = it.activeDownloads - model.id) }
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
        _state.update { it.copy(isGenerating = false, searchingMessageId = null) }
    }

    fun regenerateLastReply() {
        val cur = _state.value
        if (cur.isGenerating) return
        // Check readiness BEFORE removing or persisting the previous turn.
        if (!cur.isReadyToChat) {
            _state.update { it.copy(showSettings = true) }
            return
        }
        val conv = cur.activeConversation ?: return
        val lastUser = conv.messages.lastOrNull { it.role == MessageRole.USER } ?: return
        val trimmedMsgs = conv.messages.toMutableList()
        if (trimmedMsgs.lastOrNull()?.role == MessageRole.ASSISTANT) trimmedMsgs.removeAt(trimmedMsgs.lastIndex)
        if (trimmedMsgs.lastOrNull()?.id == lastUser.id) trimmedMsgs.removeAt(trimmedMsgs.lastIndex)
        val updated = cur.conversations.map { if (it.id == conv.id) it.copy(messages = trimmedMsgs) else it }
        store.saveConversations(updated)
        _state.update { it.copy(conversations = updated) }
        sendPrompt(lastUser.content)
    }

    fun sendPrompt(overrideText: String? = null) {
        val cur = _state.value
        val text = (overrideText ?: cur.composerText).trim()
        if (text.isEmpty() || cur.isGenerating) return
        if (!cur.isReadyToChat) {
            _state.update { it.copy(showSettings = true) }
            return
        }

        val now = System.currentTimeMillis()
        val existing = cur.activeConversation
        val convId = existing?.id ?: UUID.randomUUID().toString()
        val previousUserPrompt = WebSearchIntent.lastTopic(existing?.messages.orEmpty().filter { it.role == MessageRole.USER }.map { it.content })
        val webQuery = if (cur.settings.webSearchEnabled) WebSearchIntent.query(text, previousUserPrompt) else null
        val decision = PromptRouter.classify(text)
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

        val nextConvs = if (existing != null) {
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
        store.saveConversations(nextConvs)

        val turns = inferenceHistory((existing?.messages ?: emptyList()) + userMsg)
        val contextTokens = phoneContextTokens(chosen, ramGB)

        activeGenerationId = generationId
        val composerText = composerTextAfterSend(drafts, cur.activeConversationId, convId, cur.composerText, overrideText)
        _state.update {
            it.copy(
                conversations = nextConvs,
                activeConversationId = convId,
                composerText = composerText,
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
                val systemPrompt = buildPhoneSystemPrompt(decision, web, contextTokens)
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
                store.saveConversations(_state.value.conversations)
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
    now: LocalDate = LocalDate.now()
): String {
    var base = "You are Cloudless, a helpful, concise AI assistant running locally on the user's device. Answer directly in clear prose without filler. ${WebSearchPrompt.todayLine(now)}"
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
