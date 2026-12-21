import Foundation
import SwiftUI

@MainActor
@Observable
public final class CloudlessViewModel {
    public let store: ChatStore
    public let downloader: ModelDownloader
    public let llamaEngine: LlamaEngine

    public var conversations: [Conversation] = []
    public var activeConversationID: UUID?
    public var searchQuery: String = ""
    public var composerText: String = ""
    var document: LocalDocument?
    let speech = LocalSpeech()
    var localDocumentChat: Bool {
        document != nil || activeConversation?.messages.contains {
            $0.role == .user && $0.content.hasPrefix(LocalDocument.marker)
        } == true
    }
    public var modelSelection: ModelSelection = .auto

    public var installedModelIDs: Set<String> = []
    public var activeDownloads: [String: ModelDownloadProgress] = [:]
    public var pausedDownloads: [String: Int64] = [:]
    public var downloadErrors: [String: String] = [:]

    public var isGenerating: Bool = false
    /// The reply waiting on a web search, while the search runs.
    public var searchingMessageID: UUID?
    public var activeGenerationError: String?
    /// The reply a picture is being made for, and what is happening.
    public var pictureWork: PictureWork?
    /// The picture request Apple's Image Playground sheet is open for.
    public var pendingPicture: PendingPicture?
    /// Whether the Image Playground sheet is on screen. Turns false the moment it closes.
    public var pictureSheetShown: Bool = false

    /// Whether this device can make pictures right now. A cheap system check, asked each time,
    /// since Apple Intelligence can be turned on or finish downloading while the app is open.
    public var pictureSupport: PhonePictureSupport { PictureMaker.support() }
    public var settings: ChatStore.PersistedSettings
    public var hardware: DeviceHardwareInfo
    public var storageUsage: StorageUsageSnapshot

    public private(set) var historySaveError: String?
    public private(set) var settingsSaveFailed = false
    private(set) var pendingPictureData: [String: Data] = [:]
    private var picturesPendingDeletion: [ChatMessage] = []

    /// In-memory history remains available to retry or export after a disk write fails.
    @discardableResult
    public func saveHistory() -> Bool {
        do {
            try persistPendingPictures()
            try store.saveConversations(conversations)
            finishHistorySave()
            return true
        } catch {
            historySaveError = error.localizedDescription
            return false
        }
    }

    private func persistPendingPictures() throws {
        let retained = Set(conversations.flatMap { $0.messages.compactMap(\.pictureFile) })
        for (name, data) in pendingPictureData where retained.contains(name) {
            try store.persistPicture(data, named: name)
        }
    }

    private func finishHistorySave() {
        let retained = Set(conversations.flatMap { $0.messages.compactMap(\.pictureFile) })
        store.deletePictures(of: picturesPendingDeletion.filter { !retained.contains($0.pictureFile ?? "") })
        picturesPendingDeletion.removeAll()
        pendingPictureData.removeAll()
        historySaveError = nil
    }

    public var showSettings: Bool = false
    public var showConversations: Bool = false

    let reviewPrompt = AppReviewPromptManager.shared

    private let webSearch = WebSearchClient()
    private var generationTask: Task<Void, Never>?
    private var activeGenerationID: UUID?
    private var activeDownloadAttempts: [String: UUID] = [:]
    private var drafts: [String: String] = [:]

    private func draftKey(for id: UUID?) -> String {
        id?.uuidString ?? "__new__"
    }

    private func saveCurrentDraft() {
        let key = draftKey(for: activeConversationID)
        if composerText.isEmpty {
            drafts.removeValue(forKey: key)
        } else {
            drafts[key] = composerText
        }
    }

    public init(store: ChatStore = ChatStore()) {
        self.store = store
        store.removeObsoleteDownloads(for: MobileCatalog.all)
        self.downloader = ModelDownloader(store: store)
        self.llamaEngine = LlamaEngine()
        let loadedSettings = store.loadSettings()
        self.settings = loadedSettings
        self.hardware = DeviceHardwareInfo.current()
        self.storageUsage = store.storageUsage(limitGB: loadedSettings.storageLimitGB)
        // A reply the app was closed on before its first word is saved empty. Drop it so it is
        // not shown, counted or sent back to the model.
        self.conversations = store.loadConversations()
            .map { conversation in
                var cleaned = conversation
                cleaned.messages.removeAll { $0.role == .assistant && $0.content.isEmpty && $0.reasoning.isEmpty }
                return cleaned
            }
            .sorted { $0.updatedAt > $1.updatedAt }
        self.activeConversationID = conversations.first?.id
        refreshInstalledModels()
    }

    public var activeConversation: Conversation? {
        guard let id = activeConversationID else { return nil }
        return conversations.first { $0.id == id }
    }

    public var filteredConversations: [Conversation] {
        store.search(conversations: conversations, query: searchQuery)
    }

    public var recommendedModelIDs: Set<String> {
        Set(MobileCatalog.recommendedModelIDs(ramGB: hardware.totalMemoryGB))
    }

    public var isReadyToChat: Bool {
        !installedModelIDs.isEmpty
    }

    public var statusCaption: String {
        if installedModelIDs.isEmpty {
            return "Download a local model to begin"
        }
        let count = installedModelIDs.count
        return "\(count) local \(count == 1 ? "model" : "models") ready. Your chats stay on this device."
    }

    public func refreshInstalledModels() {
        installedModelIDs = Set(store.installedModelIDs())
        pausedDownloads = Dictionary(uniqueKeysWithValues: MobileCatalog.all.compactMap { model in
            let bytes = store.partialBytes(model)
            return bytes > 0 ? (model.id, bytes) : nil
        })
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
        hardware = DeviceHardwareInfo.current()
    }

    public func restoreChatArchive(_ data: Data) throws -> Int {
        try persistPendingPictures()
        let added = try store.restoreArchive(data, into: conversations)
        if let first = added.first {
            conversations.insert(contentsOf: added, at: 0)
            selectConversation(first.id)
            finishHistorySave()
            refreshInstalledModels()
        }
        return added.count
    }

    public func newChat() {
        saveCurrentDraft()
        speech.stop()
        document = nil
        stopGeneration()
        activeGenerationError = nil
        activeConversationID = nil
        composerText = drafts[draftKey(for: nil)] ?? ""
    }

    public func selectConversation(_ id: UUID) {
        saveCurrentDraft()
        speech.stop()
        document = nil
        stopGeneration()
        activeGenerationError = nil
        activeConversationID = id
        composerText = drafts[draftKey(for: id)] ?? ""
        showConversations = false
    }

    public func deleteConversation(_ id: UUID) {
        drafts.removeValue(forKey: draftKey(for: id))
        if activeConversationID == id {
            speech.stop()
            document = nil
            stopGeneration()
            activeConversationID = nil
            composerText = drafts[draftKey(for: nil)] ?? ""
        }
        if let removed = conversations.first(where: { $0.id == id }) {
            picturesPendingDeletion.append(contentsOf: removed.messages)
        }
        conversations.removeAll { $0.id == id }
        saveHistory()
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
    }

    public func renameConversation(_ id: UUID, title: String) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let idx = conversations.firstIndex(where: { $0.id == id }) else { return }
        conversations[idx].title = trimmed
        conversations[idx].updatedAt = Date()
        saveHistory()
    }

    public func updateSettings(_ mutate: (inout ChatStore.PersistedSettings) -> Void) {
        mutate(&settings)
        retrySettingsSave()
    }

    public func retrySettingsSave() {
        settingsSaveFailed = !store.saveSettings(settings)
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
    }

    public func clearCache() {
        store.clearCache()
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
    }

    public func startDownload(_ model: MobileModelDefinition) {
        guard activeDownloads[model.id] == nil else { return }
        let attemptID = UUID()
        activeDownloadAttempts[model.id] = attemptID
        downloadErrors[model.id] = nil
        activeDownloads[model.id] = ModelDownloadProgress(
            modelId: model.id,
            receivedBytes: pausedDownloads[model.id] ?? 0,
            totalBytes: model.sizeBytes,
            speedBytesPerSecond: 0,
            phase: .downloading
        )
        Task { [weak self] in
            guard let self else { return }
            do {
                _ = try await downloader.download(model, attemptID: attemptID, storageLimitGB: settings.storageLimitGB) { [weak self] progress in
                    Task { @MainActor [weak self] in
                        guard let self, self.activeDownloadAttempts[model.id] == attemptID else { return }
                        self.activeDownloads[model.id] = progress
                    }
                }
                guard activeDownloadAttempts[model.id] == attemptID else { return }
                activeDownloadAttempts.removeValue(forKey: model.id)
                activeDownloads.removeValue(forKey: model.id)
                refreshInstalledModels()
                Haptics.success()
            } catch {
                guard activeDownloadAttempts[model.id] == attemptID else { return }
                activeDownloadAttempts.removeValue(forKey: model.id)
                activeDownloads.removeValue(forKey: model.id)
                if case ModelDownloadError.cancelled = error {
                    // User cancelled; do not show an error banner.
                } else {
                    downloadErrors[model.id] = error.localizedDescription
                }
                refreshInstalledModels()
            }
        }
    }

    public func cancelDownload(_ model: MobileModelDefinition) {
        if let attemptID = activeDownloadAttempts[model.id] {
            downloader.cancel(attemptID: attemptID)
        }
    }

    public func discardDownload(_ model: MobileModelDefinition) {
        do {
            try downloader.discardPartial(model)
            downloadErrors[model.id] = nil
        } catch {
            downloadErrors[model.id] = error.localizedDescription
        }
        refreshInstalledModels()
    }

    public func deleteModel(_ model: MobileModelDefinition) {
        Task {
            await llamaEngine.unload()
            try? store.deleteModel(model)
            if case .model(let selectedID) = modelSelection, selectedID == model.id {
                modelSelection = .auto
            }
            refreshInstalledModels()
        }
    }

    public func sendPrompt(_ overrideText: String? = nil, searchOnce: String? = nil) {
        let question = (overrideText ?? composerText).trimmingCharacters(in: .whitespacesAndNewlines)
        let attachment = overrideText == nil ? document : nil
        let text = attachment?.message(question.isEmpty ? "Summarize this excerpt." : question) ?? question
        let isDocument = text.hasPrefix(LocalDocument.marker)
        guard !text.isEmpty, !isGenerating else { return }

        reviewPrompt?.cancelPendingRequest()

        // A picture request is answered with a picture, or with why this device can't make one.
        speech.stop()
        let picture = ImageIntentDetector.detect(question)
        if !isDocument && picture.isImageRequest && searchOnce == nil {
            sendPictureRequest(text: text, prompt: picture.imagePrompt, overrideText: overrideText)
            return
        }

        if !isReadyToChat {
            showSettings = true
            return
        }

        Haptics.tap()
        drafts.removeValue(forKey: draftKey(for: activeConversationID))
        // Regenerate and starter prompts send their own text, so what is typed in the composer stays.
        if overrideText == nil {
            document = nil
            composerText = ""
        }
        activeGenerationError = nil

        let title = isDocument ? String(text.dropFirst(LocalDocument.marker.count).prefix { $0 != "\n" }) : text
        let convID: UUID
        // The question before this one, for a follow-up such as "search the web for the answer".
        let previousUserPrompt = WebSearchIntent.lastTopic(in: (activeConversation?.messages ?? []).filter { $0.role == .user }.map(\.content))
        if let existingID = activeConversationID, conversations.contains(where: { $0.id == existingID }) {
            convID = existingID
        } else {
            let created = Conversation(title: ChatStore.makeTitle(from: title))
            conversations.insert(created, at: 0)
            activeConversationID = created.id
            convID = created.id
        }

        guard let convIndex = conversations.firstIndex(where: { $0.id == convID }) else { return }
        conversations[convIndex].messages.append(ChatMessage(role: .user, content: text))
        if conversations[convIndex].messages.count == 1 {
            conversations[convIndex].title = ChatStore.makeTitle(from: title)
        }
        conversations[convIndex].updatedAt = Date()

        let decision = PromptRouter.classify(isDocument ? "Summarize the document" : text)
        guard let chosenModel = resolveModel(for: decision) else {
            showSettings = true
            return
        }

        let webQuery = localDocumentChat ? nil : searchOnce ?? (settings.webSearchEnabled
            ? WebSearchIntent.query(for: text, previousUserPrompt: previousUserPrompt) : nil)

        let assistantID = UUID()
        let assistantMsg = ChatMessage(
            id: assistantID,
            role: .assistant,
            content: "",
            modelLabel: chosenModel.shortName,
            webQuery: webQuery
        )
        conversations[convIndex].messages.append(assistantMsg)
        saveHistory()

        // A reply that stopped before any answer, such as one that only thought, is left out.
        let historyTurns: [InferenceTurn] = conversations[convIndex].messages
            .dropLast()
            .filter { $0.role == .user || !$0.content.isEmpty }
            .map { InferenceTurn(role: $0.role.rawValue, content: $0.content) }

        let contextTokens = phoneContextTokens(for: chosenModel, ramGB: hardware.totalMemoryGB)
        let generationID = UUID()
        activeGenerationID = generationID
        isGenerating = true

        generationTask = Task { [weak self] in
            guard let self else { return }
            var searchFailed = false
            var web: PhoneWebContext = .none
            if let webQuery {
                searchingMessageID = assistantID
                do {
                    let sources = try await webSearch.search(webQuery)
                    let pages = sources.isEmpty ? [:] : await webSearch.readPages(sources)
                    web = sources.isEmpty ? .noResults(query: webQuery) : .results(query: webQuery, sources: sources, pages: pages)
                    updateAssistantSources(conversationID: convID, messageID: assistantID, sources: sources)
                } catch {
                    searchFailed = true
                    web = .failed(query: webQuery)
                    updateAssistantSources(conversationID: convID, messageID: assistantID, sources: [])
                }
                if searchingMessageID == assistantID { searchingMessageID = nil }
                // Stop, a new chat or another send while the search ran ends this reply.
                guard activeGenerationID == generationID, !Task.isCancelled else {
                    removeEmptyAssistantMessage(conversationID: convID, messageID: assistantID)
                    saveHistory()
                    return
                }
            }

            let systemPrompt = buildPhoneSystemPrompt(
                decision: decision,
                web: web,
                contextTokens: contextTokens,
                picturesAvailable: pictureSupport.isAvailable
            )
            let started = Date()
            var rawBuffer = ""
            var separateReasoning = ""
            var thinkingFinishedAt: Date?

            do {
                let fileURL = store.modelFileURL(for: chosenModel)
                let stream = llamaEngine.streamCompletion(
                    modelDef: chosenModel,
                    modelFileURL: fileURL,
                    turns: historyTurns,
                    systemPrompt: systemPrompt,
                    enableThinking: decision.enableThinking,
                    // Thinking takes room of its own, so a thinking reply gets more.
                    maxTokens: decision.enableThinking ? 2048 : 1024
                )
                for try await chunk in stream {
                    guard activeGenerationID == generationID else { break }
                    if !chunk.reasoningDelta.isEmpty {
                        separateReasoning += chunk.reasoningDelta
                    }
                    if !chunk.textDelta.isEmpty {
                        rawBuffer += chunk.textDelta
                    }
                    let parsed = ThinkParser.parse(rawBuffer)
                    let combinedReasoning = separateReasoning.isEmpty ? parsed.reasoning : separateReasoning
                    if !combinedReasoning.isEmpty && !parsed.isThinking && !parsed.content.isEmpty && thinkingFinishedAt == nil {
                        thinkingFinishedAt = Date()
                    }
                    let thinkSec: Double? = combinedReasoning.isEmpty
                        ? nil
                        : (thinkingFinishedAt ?? Date()).timeIntervalSince(started)
                    updateAssistantMessage(
                        conversationID: convID,
                        messageID: assistantID,
                        content: parsed.content,
                        reasoning: combinedReasoning,
                        thinkingSeconds: thinkSec,
                        tokensPerSecond: chunk.tokensPerSecond
                    )
                }
            } catch {
                if !Task.isCancelled && activeGenerationID == generationID {
                    activeGenerationError = error.localizedDescription
                }
            }

            if !Task.isCancelled && activeGenerationID == generationID && activeGenerationError == nil,
               let reply = conversations.first(where: { $0.id == convID })?.messages.first(where: { $0.id == assistantID }),
               reply.content.isEmpty && !reply.reasoning.isEmpty {
                activeGenerationError = "The reply ran out of room while thinking. Tap Regenerate to try again."
            }

            removeEmptyAssistantMessage(conversationID: convID, messageID: assistantID)
            if activeGenerationID == generationID {
                isGenerating = false
                generationTask = nil
                activeGenerationID = nil
                if let reply = activeConversation?.messages.last, reply.id == assistantID {
                    reviewPrompt?.finishedReply(reply, cancelled: Task.isCancelled,
                                                failed: activeGenerationError != nil || searchFailed)
                }
            }
            saveHistory()
            storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
        }
    }

    public func regenerateLastReply() {
        guard !isGenerating else { return }
        guard let convID = activeConversationID,
              let idx = conversations.firstIndex(where: { $0.id == convID }),
              let lastUser = conversations[idx].messages.last(where: { $0.role == .user }) else { return }
        // Guard before modifying or persisting history so removing the last model never erases a turn.
        // Pictures don't use the chat models, so a picture request can be asked again without one.
        guard isReadyToChat || (!lastUser.content.hasPrefix(LocalDocument.marker) && ImageIntentDetector.detect(lastUser.content).isImageRequest) else {
            showSettings = true
            return
        }

        if conversations[idx].messages.last?.role == .assistant {
            let removed = conversations[idx].messages.removeLast()
            picturesPendingDeletion.append(removed)
        }
        if conversations[idx].messages.last?.id == lastUser.id {
            conversations[idx].messages.removeLast()
        }
        saveHistory()
        sendPrompt(lastUser.content)
    }

    public func stopGeneration() {
        reviewPrompt?.cancelPendingRequest()
        if pendingPicture != nil { cancelPicture() }
        activeGenerationID = nil
        searchingMessageID = nil
        generationTask?.cancel()
        generationTask = nil
        isGenerating = false
        pictureWork = nil
        pendingPicture = nil
        pictureSheetShown = false
    }

    /// Answers a picture request with a picture made on this device, or says why it can't.
    private func sendPictureRequest(text: String, prompt: String, overrideText: String?) {
        Haptics.tap()
        drafts.removeValue(forKey: draftKey(for: activeConversationID))
        if overrideText == nil {
            composerText = ""
        }
        activeGenerationError = nil

        let convID: UUID
        if let existingID = activeConversationID, conversations.contains(where: { $0.id == existingID }) {
            convID = existingID
        } else {
            let created = Conversation(title: ChatStore.makeTitle(from: text))
            conversations.insert(created, at: 0)
            activeConversationID = created.id
            convID = created.id
        }
        guard let convIndex = conversations.firstIndex(where: { $0.id == convID }) else { return }
        conversations[convIndex].messages.append(ChatMessage(role: .user, content: text))
        if conversations[convIndex].messages.count == 1 {
            conversations[convIndex].title = ChatStore.makeTitle(from: text)
        }
        let assistantID = UUID()
        conversations[convIndex].messages.append(ChatMessage(id: assistantID, role: .assistant, content: "", modelLabel: "Image Playground"))
        conversations[convIndex].updatedAt = Date()
        saveHistory()

        switch pictureSupport {
        case .unavailable(let reason):
            setAssistantPicture(conversationID: convID, messageID: assistantID, content: reason, pictureFile: nil)
            saveHistory()
        case .available:
            // The chat model makes room, so the two never compete for memory.
            let engine = llamaEngine
            Task { await engine.unload() }
            activeGenerationID = UUID()
            isGenerating = true
            pictureWork = PictureWork(messageID: assistantID, status: "Choose a picture in Image Playground\u{2026}")
            pendingPicture = PendingPicture(conversationID: convID, messageID: assistantID, prompt: prompt)
            pictureSheetShown = true
        }
    }

    /// Image Playground handed back the picture someone chose.
    public func finishPicture(at url: URL) {
        guard let pending = pendingPicture else { return }
        let caption = PictureMaker.caption(for: pending.prompt)
        do {
            let data = try Data(contentsOf: url)
            let name = store.pictureName(for: pending.messageID, fileExtension: url.pathExtension)
            pendingPictureData[name] = data
            setAssistantPicture(conversationID: pending.conversationID, messageID: pending.messageID, content: caption, pictureFile: name)
            Haptics.success()
        } catch {
            setAssistantPicture(conversationID: pending.conversationID, messageID: pending.messageID, content: PictureMaker.savingFailedCaption, pictureFile: nil)
        }
        endPictureRequest(pending)
    }

    /// The sheet closed. A swipe down calls neither handler, so wait a moment for a chosen
    /// picture to arrive first, then treat anything still pending as cancelled.
    public func pictureSheetClosed() {
        guard let pending = pendingPicture else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { [weak self] in
            guard let self, self.pendingPicture == pending else { return }
            self.cancelPicture()
        }
    }

    /// Image Playground closed without a picture.
    public func cancelPicture() {
        guard let pending = pendingPicture else { return }
        setAssistantPicture(conversationID: pending.conversationID, messageID: pending.messageID, content: PictureMaker.cancelledCaption, pictureFile: nil)
        endPictureRequest(pending)
    }

    private func endPictureRequest(_ pending: PendingPicture) {
        pendingPicture = nil
        pictureSheetShown = false
        if pictureWork?.messageID == pending.messageID { pictureWork = nil }
        isGenerating = false
        activeGenerationID = nil
        saveHistory()
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
    }

    private func setAssistantPicture(conversationID: UUID, messageID: UUID, content: String, pictureFile: String?) {
        guard let cIdx = conversations.firstIndex(where: { $0.id == conversationID }),
              let mIdx = conversations[cIdx].messages.firstIndex(where: { $0.id == messageID }) else { return }
        conversations[cIdx].messages[mIdx].content = content
        conversations[cIdx].messages[mIdx].pictureFile = pictureFile
        if pictureFile == nil { conversations[cIdx].messages[mIdx].modelLabel = nil }
        conversations[cIdx].updatedAt = Date()
    }

    /// The file behind a reply's picture, when it is still on the device.
    public func pictureURL(for message: ChatMessage) -> URL? {
        guard let name = message.pictureFile, let url = store.pictureURL(named: name),
              FileManager.default.fileExists(atPath: url.path) else { return nil }
        return url
    }

    private func resolveModel(for decision: PromptRouteDecision) -> MobileModelDefinition? {
        switch modelSelection {
        case .auto:
            return PromptRouter.pickInstalledModel(for: decision, installedIDs: Array(installedModelIDs))
        case .model(let id):
            if installedModelIDs.contains(id), let model = MobileCatalog.model(id: id) {
                return model
            }
            return PromptRouter.pickInstalledModel(for: decision, installedIDs: Array(installedModelIDs))
        }
    }

    private func updateAssistantSources(conversationID: UUID, messageID: UUID, sources: [WebSource]) {
        guard let cIdx = conversations.firstIndex(where: { $0.id == conversationID }),
              let mIdx = conversations[cIdx].messages.firstIndex(where: { $0.id == messageID }) else { return }
        conversations[cIdx].messages[mIdx].sources = sources
    }

    private func updateAssistantMessage(
        conversationID: UUID,
        messageID: UUID,
        content: String,
        reasoning: String,
        thinkingSeconds: Double?,
        tokensPerSecond: Double?
    ) {
        guard let cIdx = conversations.firstIndex(where: { $0.id == conversationID }),
              let mIdx = conversations[cIdx].messages.firstIndex(where: { $0.id == messageID }) else { return }
        conversations[cIdx].messages[mIdx].content = content
        conversations[cIdx].messages[mIdx].reasoning = reasoning
        if let thinkingSeconds { conversations[cIdx].messages[mIdx].thinkingSeconds = thinkingSeconds }
        if let tokensPerSecond { conversations[cIdx].messages[mIdx].tokensPerSecond = tokensPerSecond }
        conversations[cIdx].updatedAt = Date()
    }

    private func removeEmptyAssistantMessage(conversationID: UUID, messageID: UUID) {
        guard let cIdx = conversations.firstIndex(where: { $0.id == conversationID }) else { return }
        conversations[cIdx].messages = dropEmptyAssistantMessage(conversations[cIdx].messages, messageID: messageID)
    }
}

/// A picture on its way: which reply it is for and what is happening.
public struct PictureWork: Equatable, Sendable {
    public let messageID: UUID
    public let status: String
}

func dropEmptyAssistantMessage(_ messages: [ChatMessage], messageID: UUID) -> [ChatMessage] {
    messages.filter { !($0.id == messageID && $0.role == .assistant && $0.content.isEmpty && $0.reasoning.isEmpty) }
}

/// What a web search gave a reply.
enum PhoneWebContext: Equatable {
    case none
    case results(query: String, sources: [WebSource], pages: [String: [String]] = [:])
    case noResults(query: String)
    case failed(query: String)
}

/// The system prompt for a phone reply: who the assistant is, today's date, chart rules when a chart
/// is wanted, and any web results, cut to fit the phone's context.
func buildPhoneSystemPrompt(
    decision: PromptRouteDecision,
    web: PhoneWebContext,
    contextTokens: Int,
    now: Date = Date(),
    picturesAvailable: Bool? = nil
) -> String {
    var base = "You are Cloudless, a helpful, concise AI assistant running locally on the user's device. Answer directly in clear prose without filler. \(WebSearchPrompt.todayLine(now))"
    base += picturePromptLine(picturesAvailable)
    if decision.wantsChart {
        base += """

When the user asks for a chart or graph, include a fenced ```cloudless-chart block containing valid JSON with keys:
{"type":"line"|"area"|"bar"|"donut"|"kpi","title":"...","subtitle":"...","unit":"...","labels":["Q1","Q2"],"series":[{"name":"Series","values":[10,20]}],"takeaway":"One concise sentence."}
"""
    }
    switch web {
    case .none:
        break
    case .results(let query, let sources, let pages):
        base += """


You searched the web for this question just now. Answer from the search results below and name the sites you used. Copy each name, day and time exactly as the results write it, for example \"Saturday at 11:00 AM\", and list each item once. If the results do not fully answer it, say what they do show. Do not say you cannot browse the web or lack real-time access.

\(WebSearchPrompt.resultsBlock(query: query, sources: sources, pages: pages, byteBudget: WebSearchPrompt.byteBudget(contextTokens: contextTokens)))
"""
    case .noResults(let query):
        base += "\n\nYou searched the web for \"\(query)\" just now and found nothing. Say so in one sentence, then answer from what you know and note that it may be out of date."
    case .failed:
        base += "\n\nA web search for this question failed just now, perhaps because the device is offline. Say in one sentence that you could not search the web, then answer from what you know and note that it may be out of date."
    }
    return base
}

/// What the chat model is told about pictures, so it neither offers code instead nor promises one it can't make.
func picturePromptLine(_ picturesAvailable: Bool?) -> String {
    switch picturesAvailable {
    case .some(true):
        return " Cloudless also makes pictures on this device: when someone asks for one in words such as \"draw a cat\" or \"make an image of a beach\", the app draws it. Never offer code, ASCII art or a written description in place of a picture."
    case .some(false):
        return " This device can't make pictures. If asked for one, say so in one sentence and mention that Cloudless on a Mac or PC can make them."
    case .none:
        return ""
    }
}
