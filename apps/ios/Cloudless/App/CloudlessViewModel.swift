import Foundation
import SwiftUI
import UIKit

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
    public var modelSelection: ModelSelection = .auto

    public var installedModelIDs: Set<String> = []
    public var activeDownloads: [String: ModelDownloadProgress] = [:]
    public var downloadErrors: [String: String] = [:]

    public var isGenerating: Bool = false
    /// The reply waiting on a web search, while the search runs.
    public var searchingMessageID: UUID?
    public var activeGenerationError: String?
    public var settings: ChatStore.PersistedSettings
    public var hardware: DeviceHardwareInfo
    public var storageUsage: StorageUsageSnapshot

    public var showSettings: Bool = false
    public var showHistorySheet: Bool = false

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
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
        hardware = DeviceHardwareInfo.current()
    }

    public func newChat() {
        saveCurrentDraft()
        stopGeneration()
        activeGenerationError = nil
        activeConversationID = nil
        composerText = drafts[draftKey(for: nil)] ?? ""
    }

    public func selectConversation(_ id: UUID) {
        saveCurrentDraft()
        stopGeneration()
        activeGenerationError = nil
        activeConversationID = id
        composerText = drafts[draftKey(for: id)] ?? ""
        showHistorySheet = false
    }

    public func deleteConversation(_ id: UUID) {
        drafts.removeValue(forKey: draftKey(for: id))
        if activeConversationID == id {
            stopGeneration()
            activeConversationID = nil
            composerText = drafts[draftKey(for: nil)] ?? ""
        }
        conversations.removeAll { $0.id == id }
        store.saveConversations(conversations)
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
    }

    public func renameConversation(_ id: UUID, title: String) {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, let idx = conversations.firstIndex(where: { $0.id == id }) else { return }
        conversations[idx].title = trimmed
        conversations[idx].updatedAt = Date()
        store.saveConversations(conversations)
    }

    public func updateSettings(_ mutate: (inout ChatStore.PersistedSettings) -> Void) {
        mutate(&settings)
        store.saveSettings(settings)
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
    }

    public func clearCache() {
        store.clearCache(excluding: downloader.activeStagingFilenames())
        storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
    }

    public func startDownload(_ model: MobileModelDefinition) {
        guard activeDownloads[model.id] == nil else { return }
        let attemptID = UUID()
        activeDownloadAttempts[model.id] = attemptID
        downloadErrors[model.id] = nil
        activeDownloads[model.id] = ModelDownloadProgress(
            modelId: model.id,
            receivedBytes: 0,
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
                UINotificationFeedbackGenerator().notificationOccurred(.success)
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
        let attemptID = activeDownloadAttempts.removeValue(forKey: model.id)
        activeDownloads.removeValue(forKey: model.id)
        if let attemptID {
            downloader.cancel(attemptID: attemptID)
        }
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

    public func sendPrompt(_ overrideText: String? = nil) {
        let text = (overrideText ?? composerText).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !isGenerating else { return }

        if !isReadyToChat {
            showSettings = true
            return
        }

        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        drafts.removeValue(forKey: draftKey(for: activeConversationID))
        // Regenerate and starter prompts send their own text, so what is typed in the composer stays.
        if overrideText == nil {
            composerText = ""
        }
        activeGenerationError = nil

        let convID: UUID
        // The question before this one, for a follow-up such as "search the web for the answer".
        let previousUserPrompt = WebSearchIntent.lastTopic(in: (activeConversation?.messages ?? []).filter { $0.role == .user }.map(\.content))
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
        conversations[convIndex].updatedAt = Date()

        let decision = PromptRouter.classify(text)
        guard let chosenModel = resolveModel(for: decision) else {
            showSettings = true
            return
        }

        let webQuery = settings.webSearchEnabled
            ? WebSearchIntent.query(for: text, previousUserPrompt: previousUserPrompt)
            : nil

        let assistantID = UUID()
        let assistantMsg = ChatMessage(
            id: assistantID,
            role: .assistant,
            content: "",
            modelLabel: chosenModel.shortName,
            webQuery: webQuery
        )
        conversations[convIndex].messages.append(assistantMsg)
        store.saveConversations(conversations)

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
            var web: PhoneWebContext = .none
            if let webQuery {
                searchingMessageID = assistantID
                do {
                    let sources = try await webSearch.search(webQuery)
                    let pages = sources.isEmpty ? [:] : await webSearch.readPages(sources)
                    web = sources.isEmpty ? .noResults(query: webQuery) : .results(query: webQuery, sources: sources, pages: pages)
                    updateAssistantSources(conversationID: convID, messageID: assistantID, sources: sources)
                } catch {
                    web = .failed(query: webQuery)
                    updateAssistantSources(conversationID: convID, messageID: assistantID, sources: [])
                }
                if searchingMessageID == assistantID { searchingMessageID = nil }
                // Stop, a new chat or another send while the search ran ends this reply.
                guard activeGenerationID == generationID, !Task.isCancelled else {
                    removeEmptyAssistantMessage(conversationID: convID, messageID: assistantID)
                    store.saveConversations(conversations)
                    return
                }
            }

            let systemPrompt = buildPhoneSystemPrompt(decision: decision, web: web, contextTokens: contextTokens)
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
            }
            store.saveConversations(conversations)
            storageUsage = store.storageUsage(limitGB: settings.storageLimitGB)
        }
    }

    public func regenerateLastReply() {
        guard !isGenerating else { return }
        // Guard before modifying or persisting history so removing the last model never erases a turn.
        guard isReadyToChat else {
            showSettings = true
            return
        }
        guard let convID = activeConversationID,
              let idx = conversations.firstIndex(where: { $0.id == convID }),
              let lastUser = conversations[idx].messages.last(where: { $0.role == .user }) else { return }

        if conversations[idx].messages.last?.role == .assistant {
            conversations[idx].messages.removeLast()
        }
        if conversations[idx].messages.last?.id == lastUser.id {
            conversations[idx].messages.removeLast()
        }
        store.saveConversations(conversations)
        sendPrompt(lastUser.content)
    }

    public func stopGeneration() {
        activeGenerationID = nil
        searchingMessageID = nil
        generationTask?.cancel()
        generationTask = nil
        isGenerating = false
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
    now: Date = Date()
) -> String {
    var base = "You are Cloudless, a helpful, concise AI assistant running locally on the user's device. Answer directly in clear prose without filler. \(WebSearchPrompt.todayLine(now))"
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
