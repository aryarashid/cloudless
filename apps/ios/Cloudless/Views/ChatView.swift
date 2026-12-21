import StoreKit
import SwiftUI
import UniformTypeIdentifiers

private struct ChatArchiveDocument: FileDocument {
    static let readableContentTypes = [UTType.json]
    let data: Data
    init(data: Data) { self.data = data }
    init(configuration: ReadConfiguration) throws {
        guard let data = configuration.file.regularFileContents else { throw CocoaError(.fileReadCorruptFile) }
        self.data = data
    }
    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: data)
    }
}

private struct SearchOnceSheet: View {
    let vm: CloudlessViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var oneTimeQuery: String

    init(vm: CloudlessViewModel) {
        self.vm = vm
        _oneTimeQuery = State(initialValue: vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    var body: some View {
        let query = oneTimeQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let limit = WebSearchIntent.maxQueryLength
        let overLimit = query.count > limit
        return NavigationStack {
            Form {
                Section {
                    TextField("Search query", text: $oneTimeQuery, axis: .vertical)
                        .lineLimit(2...5)
                        .accessibilityLabel("Search query")
                } header: {
                    Text("Search DuckDuckGo once?")
                } footer: {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(overLimit ? "Shorten the query to \(limit) characters. Currently \(query.count)." : "\(query.count) of \(limit) characters")
                            .foregroundStyle(overLimit ? Color.red : Color.secondary)
                        Text("DuckDuckGo receives this query. Cloudless may open result pages and uses them in this reply.")
                    }
                }
                Button("Search once") {
                    dismiss()
                    vm.sendPrompt(vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? query : nil, searchOnce: query)
                }
                .disabled(query.isEmpty || overLimit || vm.isGenerating)
            }
            .navigationTitle("Review search")
            .inlineNavigationTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

public struct ChatView: View {
    @Bindable var vm: CloudlessViewModel
    @FocusState private var composerFocused: Bool
    @FocusState private var searchFocused: Bool
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.requestReview) private var requestReview
    @State private var scheduledReview: UUID?
    @State private var searchOnceShown = false
    @State private var exportingArchive = false
    @State private var importingArchive = false
    @State private var archiveDocument: ChatArchiveDocument?
    @State private var archiveNotice: String?
    @State private var archiveFilename = "Cloudless chats"
    #if os(macOS)
    @Environment(\.appearsActive) private var windowIsActive
    #endif
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    private var isWide: Bool { horizontalSizeClass == .regular }
    #else
    private let isWide = true
    #endif
    @State private var splitVisibility: NavigationSplitViewVisibility = .all
    /// How far a drawer swipe has moved, while a finger is down.
    @State private var drawerDrag: CGFloat = 0

    private let starterPrompts: [(title: String, detail: String, prompt: String)] = [
        ("Chart quarterly output", "Native chart from Q1 to Q4 data", "Plot these quarterly figures as a cloudless-chart line chart with a short title and one-line takeaway: Solar (GW): Q1 82, Q2 104, Q3 118, Q4 146; Wind (GW): Q1 24, Q2 29, Q3 31, Q4 38."),
        ("Summarize meeting notes", "Action items and decisions", "Help me turn raw meeting notes into three crisp sections: Decisions, Action Items, and Open Questions."),
        ("Draft a concise note", "Plain prose without filler", "Draft a short, direct thank-you note to a teammate who stayed late to fix a release blocker."),
        ("Explain how local AI works", "Clear three-paragraph guide", "Explain how local AI models run offline on your own device in three concise paragraphs."),
    ]

    public init(vm: CloudlessViewModel) {
        self.vm = vm
    }

    public var body: some View {
        Group {
            if isWide {
                splitLayout
            } else {
                drawerLayout
            }
        }
        .onChange(of: vm.reviewPrompt?.candidate) { _, replyID in
            scheduledReview = reviewIsQuiet ? replyID : nil
        }
        .onChange(of: reviewIsQuiet) { _, quiet in
            if !quiet { scheduledReview = nil }
        }
        .onDisappear { scheduledReview = nil; vm.speech.stop() }
        .onChange(of: scenePhase) { _, phase in if phase == .background { vm.speech.stop() } }
        .onChange(of: vm.showSettings) { _, shown in if shown { vm.speech.stop() } }
        .task(id: scheduledReview) { [scheduledReview] in
            guard let replyID = scheduledReview else { return }
            await vm.reviewPrompt?.requestAfterDwell(for: replyID) {
                reviewIsQuiet && vm.activeConversation?.messages.last?.id == replyID
            } request: {
                requestReview()
            }
        }
        .fileExporter(isPresented: $exportingArchive, document: archiveDocument, contentType: .json, defaultFilename: archiveFilename) { result in
            archiveDocument = nil
            if case .failure(let error) = result { archiveNotice = error.localizedDescription }
        }
        .fileImporter(isPresented: $importingArchive, allowedContentTypes: [.json]) { result in
            do {
                let url = try result.get()
                let accessed = url.startAccessingSecurityScopedResource()
                defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
                guard size <= ChatStore.maximumArchiveBytes else { throw ChatStore.ArchiveError.tooLarge }
                let count = try vm.restoreChatArchive(Data(contentsOf: url, options: .mappedIfSafe))
                archiveNotice = count == 0 ? "These chats are already on this device." : (count == 1 ? "Restored 1 chat." : "Restored \(count) chats.")
            } catch { archiveNotice = error.localizedDescription }
        }
        .alert("Chat archive", isPresented: Binding(get: { archiveNotice != nil }, set: { if !$0 { archiveNotice = nil } })) {
            Button("Done", role: .cancel) {}
        } message: { Text(archiveNotice ?? "") }
        .sheet(isPresented: $vm.showSettings) {
            SettingsView(vm: vm)
        }
        .pictureSheet(
            isPresented: $vm.pictureSheetShown,
            prompt: vm.pendingPicture?.prompt ?? "",
            onFinish: { vm.finishPicture(at: $0) },
            onCancel: { vm.cancelPicture() }
        )
        .onChange(of: vm.pictureSheetShown) { _, shown in
            if !shown { vm.pictureSheetClosed() }
        }
    }

    private func prepareArchive(_ conversations: [Conversation]) {
        let store = vm.store
        let pendingPictures = vm.pendingPictureData
        archiveFilename = conversations.count == 1 ? "Cloudless chat" : "Cloudless chats"
        Task {
            do {
                let data = try await Task.detached { try store.exportArchive(conversations, pendingPictures: pendingPictures) }.value
                archiveDocument = ChatArchiveDocument(data: data)
                exportingArchive = true
            } catch { archiveNotice = error.localizedDescription }
        }
    }

    private var reviewIsQuiet: Bool {
        #if os(macOS)
        guard windowIsActive else { return false }
        #endif
        return scenePhase == .active && !composerFocused && !searchFocused && vm.composerText.isEmpty
            && !vm.isGenerating && vm.activeGenerationError == nil && vm.downloadErrors.isEmpty
            && vm.activeDownloads.isEmpty && !vm.showSettings && !vm.showConversations
            && !vm.pictureSheetShown && drawerDrag == 0
    }

    // MARK: - Layout

    /// iPad and wide windows: the chats stay in a sidebar beside the conversation.
    private var splitLayout: some View {
        NavigationSplitView(columnVisibility: $splitVisibility) {
            ConversationList(vm: vm, searchFocused: $searchFocused)
                .hiddenSidebarBar()
                .navigationSplitViewColumnWidth(min: 260, ideal: 300, max: 360)
        } detail: {
            chatScreen(showsDrawerButton: false)
        }
        .navigationSplitViewStyle(.balanced)
    }

    /// iPhone: the chats slide in from the left edge and push the conversation aside.
    private var drawerLayout: some View {
        GeometryReader { geo in
            let width = min(geo.size.width * 0.84, 340)
            let progress = drawerProgress(width: width)
            ZStack(alignment: .leading) {
                chatScreen(showsDrawerButton: true)
                    .overlay {
                        if progress > 0 || vm.showConversations {
                            Color.black
                                .opacity(0.32 * progress)
                                .ignoresSafeArea()
                                .allowsHitTesting(vm.showConversations)
                                .onTapGesture { setDrawer(open: false) }
                                .accessibilityHidden(true)
                        }
                    }
                    .offset(x: width * progress)
                    .accessibilityHidden(vm.showConversations)

                ConversationList(vm: vm, searchFocused: $searchFocused, onDone: { setDrawer(open: false) })
                    .frame(width: width)
                    .offset(x: -width * (1 - progress))
                    .shadow(color: .black.opacity(0.18 * progress), radius: 16, x: 4)
                    .accessibilityHidden(!vm.showConversations)
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { setDrawer(open: false) }
            }
            .simultaneousGesture(drawerGesture(width: width))
        }
    }

    private func drawerProgress(width: CGFloat) -> CGFloat {
        let base: CGFloat = vm.showConversations ? width : 0
        return min(max((base + drawerDrag) / width, 0), 1)
    }

    private func drawerGesture(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 14, coordinateSpace: .global)
            .onChanged { value in
                let dx = value.translation.width
                guard abs(dx) > abs(value.translation.height) else { return }
                // Closed: only a swipe that starts at the left edge opens it, so chat scrolling
                // and text selection keep working. Open: a swipe left anywhere closes it.
                if vm.showConversations {
                    // Only a drag that starts on the dimmed chat closes it, so swiping a chat
                    // row to delete it doesn't.
                    guard value.startLocation.x > width - 8 else { return }
                    drawerDrag = min(dx, 0)
                } else if value.startLocation.x < 28 {
                    if composerFocused { composerFocused = false }
                    drawerDrag = max(dx, 0)
                }
            }
            .onEnded { value in
                guard drawerDrag != 0 else { return }
                let projected = (vm.showConversations ? width : 0) + value.predictedEndTranslation.width
                let open = vm.showConversations ? projected > width * 0.6 : projected > width * 0.4
                withAnimation(reduceMotion ? nil : Self.drawerAnimation) {
                    vm.showConversations = open
                    drawerDrag = 0
                }
            }
    }

    private func setDrawer(open: Bool) {
        if open { composerFocused = false }
        withAnimation(reduceMotion ? nil : Self.drawerAnimation) {
            vm.showConversations = open
            drawerDrag = 0
        }
    }

    private static let drawerAnimation = Animation.spring(response: 0.34, dampingFraction: 0.9)

    private func chatScreen(showsDrawerButton: Bool) -> some View {
        NavigationStack {
            VStack(spacing: 0) {
                if let conv = vm.activeConversation, !conv.messages.isEmpty {
                    conversationTimeline(conv)
                } else {
                    emptyState
                }

                if let error = vm.historySaveError {
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(spacing: 6) {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.caption)
                                .foregroundStyle(CloudlessTheme.warningText)
                                .accessibilityHidden(true)
                            Text("Unsaved chat history")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(CloudlessTheme.inkPrimary)
                        }
                        Text(error)
                            .font(.caption)
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                        HStack(spacing: 12) {
                            Button("Retry") { vm.saveHistory() }
                                .buttonStyle(.bordered)
                            Button("Export") { prepareArchive(vm.conversations) }
                                .buttonStyle(.bordered)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(CloudlessTheme.surface)
                    .overlay(alignment: .top) { Divider().overlay(CloudlessTheme.hairline) }
                    .accessibilityElement(children: .contain)
                }

                if let err = vm.activeGenerationError {
                    errorBanner(err)
                }

                composerBar
            }
            .background(CloudlessTheme.canvas)
            .inlineNavigationTitle()
            .toolbar {
                if showsDrawerButton {
                    ToolbarItem(placement: .barLeading) {
                        Button {
                            setDrawer(open: true)
                        } label: {
                            Image(systemName: "sidebar.left")
                                .foregroundStyle(CloudlessTheme.inkPrimary)
                        }
                        .accessibilityLabel("Chats")
                    }
                }

                ToolbarItem(placement: .principal) {
                    HStack(spacing: 7) {
                        BrandMark(size: 18)
                        Text(vm.activeConversation?.title ?? "Cloudless")
                            .font(.system(.subheadline, weight: .semibold))
                            .foregroundStyle(CloudlessTheme.inkPrimary)
                            .lineLimit(1)
                    }
                }

                ToolbarItemGroup(placement: .barTrailing) {
                    Menu {
                        Button("Export this chat") {
                            if let chat = vm.activeConversation { prepareArchive([chat]) }
                        }.disabled(vm.activeConversation == nil)
                        Button("Export all chats") { prepareArchive(vm.conversations) }
                            .disabled(vm.conversations.isEmpty)
                        Button("Restore chats from file") { importingArchive = true }
                            .disabled(vm.isGenerating)
                    } label: { Image(systemName: "archivebox") }
                    .accessibilityLabel("Chat archives")
                    Button {
                        vm.newChat()
                    } label: {
                        Image(systemName: "square.and.pencil")
                            .foregroundStyle(CloudlessTheme.inkPrimary)
                    }
                    .keyboardShortcut("n", modifiers: .command)
                    .accessibilityLabel("New chat")

                    Button {
                        vm.showSettings = true
                    } label: {
                        Image(systemName: "slider.horizontal.3")
                            .foregroundStyle(CloudlessTheme.inkPrimary)
                    }
                    .keyboardShortcut(",", modifiers: .command)
                    .accessibilityLabel("Settings")
                }
            }
        }
    }

    private var emptyState: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                Spacer(minLength: 28)

                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 10) {
                        BrandMark(size: 26)
                        Text("New conversation")
                            .font(.system(.title2, weight: .semibold))
                            .accessibilityAddTraits(.isHeader)
                            .foregroundStyle(CloudlessTheme.inkPrimary)
                    }
                    Text(vm.statusCaption)
                        .font(.subheadline)
                        .foregroundStyle(CloudlessTheme.inkSecondary)
                }

                if !vm.isReadyToChat {
                    setupCard
                }

                VStack(spacing: 0) {
                    ForEach(Array(starterPrompts.enumerated()), id: \.offset) { idx, item in
                        Button {
                            vm.sendPrompt(item.prompt)
                        } label: {
                            Group {
                                if dynamicTypeSize >= .xxLarge {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text(item.title)
                                            .font(.system(.subheadline, weight: .medium))
                                            .foregroundStyle(CloudlessTheme.inkPrimary)
                                        Text(item.detail)
                                            .font(.caption)
                                            .foregroundStyle(CloudlessTheme.inkMuted)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                } else {
                                    HStack(alignment: .firstTextBaseline, spacing: 12) {
                                        Text(item.title)
                                            .font(.system(.subheadline, weight: .medium))
                                            .foregroundStyle(CloudlessTheme.inkPrimary)
                                        Spacer(minLength: 8)
                                        Text(item.detail)
                                            .font(.caption)
                                            .foregroundStyle(CloudlessTheme.inkMuted)
                                            .multilineTextAlignment(.trailing)
                                    }
                                }
                            }
                            .padding(.vertical, 13)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)

                        if idx < starterPrompts.count - 1 {
                            Divider().overlay(CloudlessTheme.hairline)
                        }
                    }
                }
                .padding(.horizontal, 2)
                .overlay(alignment: .top) { Divider().overlay(CloudlessTheme.hairline) }
                .overlay(alignment: .bottom) { Divider().overlay(CloudlessTheme.hairline) }

                Spacer(minLength: 20)
            }
            .padding(.horizontal, 20)
        }
        .scrollDismissesKeyboard(.interactively)
    }

    private var setupCard: some View {
        let starter = MobileCatalog.defaultStarterModel(ramGB: vm.hardware.totalMemoryGB)
        let activeProgress = vm.activeDownloads[starter.id]

        return VStack(alignment: .leading, spacing: 12) {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 8) {
                        RoleGlyph(role: starter.role, size: 14)
                        Text("Recommended for this device")
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                    }
                    Text("\(vm.hardware.totalMemoryGB) GB RAM")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CloudlessTheme.inkMuted)
                }
            } else {
                HStack(spacing: 8) {
                    RoleGlyph(role: starter.role, size: 14)
                    Text("Recommended for this device")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CloudlessTheme.inkSecondary)
                    Spacer()
                    Text("\(vm.hardware.totalMemoryGB) GB RAM")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(CloudlessTheme.inkMuted)
                }
            }

            VStack(alignment: .leading, spacing: 3) {
                Text("\(starter.displayName) (\(starter.parameterLabel))")
                    .font(.system(.headline, weight: .semibold))
                    .foregroundStyle(CloudlessTheme.inkPrimary)
                Text("\(starter.formattedSize) download. Runs locally on this device.")
                    .font(.caption)
                    .foregroundStyle(CloudlessTheme.inkSecondary)
            }

            if activeProgress == nil, let bytes = vm.pausedDownloads[starter.id] {
                Text("\(formatBytes(bytes)) saved, \(formatBytes(max(0, starter.sizeBytes - bytes))) left")
                    .font(.caption.monospacedDigit())
                    .foregroundStyle(CloudlessTheme.inkSecondary)
            }
            if let progress = activeProgress {
                VStack(alignment: .leading, spacing: 6) {
                    ProgressView(value: progress.fraction)
                        .accessibilityLabel("Downloading \(starter.displayName)")
                        .tint(CloudlessTheme.accent)
                    HStack {
                        Text(progress.phase == .verifying ? "Verifying download..." : "\(Int(progress.fraction * 100))% downloaded")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                        Spacer()
                        Button("Pause") { vm.cancelDownload(starter) }
                            .font(.callout.weight(.medium))
                            .frame(minHeight: 44)
                            .accessibilityLabel("Pause download")
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                    }
                }
            } else if dynamicTypeSize.isAccessibilitySize {
                VStack(spacing: 10) {
                    setupDownloadButton(for: starter)
                    setupAllModelsButton(fullWidth: true)
                }
            } else {
                HStack(spacing: 10) {
                    setupDownloadButton(for: starter)
                    setupAllModelsButton(fullWidth: false)
                }
            }

            if let err = vm.downloadErrors[starter.id] {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .padding(16)
        .background(CloudlessTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(CloudlessTheme.hairline, lineWidth: 1)
        )
    }

    private func setupDownloadButton(for starter: MobileModelDefinition) -> some View {
        Button {
            vm.startDownload(starter)
        } label: {
            Text(vm.pausedDownloads[starter.id] == nil ? "Download \(starter.shortName)" : "Resume \(starter.shortName)")
                .font(.subheadline.weight(.semibold))
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(CloudlessTheme.inkPrimary)
                .foregroundStyle(CloudlessTheme.canvas)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func setupAllModelsButton(fullWidth: Bool) -> some View {
        Button {
            vm.showSettings = true
        } label: {
            Text("All models")
                .font(.subheadline.weight(.medium))
                .multilineTextAlignment(.center)
                .frame(maxWidth: fullWidth ? .infinity : nil)
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .background(CloudlessTheme.canvas)
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(CloudlessTheme.hairline, lineWidth: 1)
                )
        }
        .buttonStyle(.plain)
    }

    private func conversationTimeline(_ conv: Conversation) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    let tryAgain = offersTryAgain(messages: conv.messages, isGenerating: vm.isGenerating)
                    ForEach(conv.messages) { msg in
                        MessageRow(
                            message: msg,
                            speech: vm.speech,
                            isLastAssistant: msg.id == conv.messages.last?.id && msg.role == .assistant,
                            isStreaming: vm.isGenerating && msg.id == conv.messages.last?.id,
                            isSearching: vm.searchingMessageID == msg.id,
                            showsTryAgain: tryAgain && msg.id == conv.messages.last?.id,
                            picture: msg.pictureFile == nil ? nil : vm.pictureURL(for: msg),
                            pictureStatus: vm.pictureWork?.messageID == msg.id ? vm.pictureWork?.status : nil,
                            onRegenerate: { vm.regenerateLastReply() }
                        )
                        .id(msg.id)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 16)
            }
            .scrollDismissesKeyboard(.interactively)
            // Open a chat at its latest message, on launch and when another chat is picked.
            .onChange(of: conv.id, initial: true) { _, _ in
                if let lastID = conv.messages.last?.id {
                    proxy.scrollTo(lastID, anchor: .bottom)
                }
            }
            .onChange(of: "\(conv.messages.last?.content ?? "")\(conv.messages.last?.pictureFile ?? "")") { _, _ in
                if let lastID = conv.messages.last?.id {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.15)) {
                        proxy.scrollTo(lastID, anchor: .bottom)
                    }
                }
            }
        }
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "exclamationmark.triangle")
                .font(.caption)
                .foregroundStyle(CloudlessTheme.warningText)
                .accessibilityHidden(true)
            Text(message)
                .font(.caption)
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 3)
                .padding(.vertical, 6)
            Spacer()
            Button {
                vm.activeGenerationError = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2)
                    .foregroundStyle(CloudlessTheme.inkSecondary)
                    .frame(minWidth: 44, minHeight: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("Dismiss error")
        }
        .padding(.leading, 14)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .background(CloudlessTheme.surface)
        .overlay(alignment: .top) { Divider().overlay(CloudlessTheme.hairline) }
    }

    private var composerBar: some View {
        VStack(spacing: 8) {
            VStack(spacing: 8) {
                if let document = vm.document {
                    HStack {
                        Text(document.label).font(.caption).lineLimit(2)
                        Spacer()
                        Button("Remove") { vm.document = nil }.font(.caption)
                    }
                }
                if vm.speech.listening {
                    HStack {
                        Text(vm.speech.transcript.isEmpty ? "Listening…" : vm.speech.transcript)
                            .font(.callout).lineLimit(3)
                        Spacer()
                        Button("Cancel") { vm.speech.stop() }
                    }
                }
                HStack(spacing: 4) {
                    AttachDocumentButton(vm: vm)
                    TextField(vm.document == nil ? "Ask anything" : "Summarize this excerpt", text: $vm.composerText, axis: .vertical)
                        .lineLimit(1...6)
                        .font(.body)
                        .foregroundStyle(CloudlessTheme.inkPrimary)
                        .focused($composerFocused)
                        .submitLabel(.send)
                        .onSubmit {
                            if !vm.speech.listening { vm.sendPrompt() }
                        }
                    Button {
                        if vm.speech.readingID != nil { vm.speech.stop() }
                        else if vm.speech.listening { vm.speech.finish(into: vm) }
                        else { vm.speech.dictate(into: vm) }
                    } label: {
                        Image(systemName: vm.speech.readingID != nil ? "stop.fill" : vm.speech.listening ? "checkmark" : "mic")
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .accessibilityLabel(vm.speech.readingID != nil ? "Stop reading" : vm.speech.listening ? "Finish dictation" : "Dictate on device")
                }

                HStack(spacing: 10) {
                    modelPickerMenu
                    if vm.localDocumentChat {
                        Label("Local only", systemImage: "lock").font(.caption)
                    } else {
                        Button {
                            searchOnceShown = true
                        } label: {
                            Label(vm.settings.webSearchEnabled ? "Auto web" : "Local only", systemImage: "globe")
                                .font(.caption)
                                .frame(minHeight: 44)
                                .contentShape(Rectangle())
                                .padding(.vertical, dynamicTypeSize.isAccessibilitySize ? 0 : -10)
                        }
                        .accessibilityLabel("Web search, \(vm.settings.webSearchEnabled ? "automatic" : "local only")")
                        .accessibilityHint("Edit a query and search DuckDuckGo once")
                        .disabled(vm.isGenerating)
                        .sheet(isPresented: $searchOnceShown) {
                            SearchOnceSheet(vm: vm)
                        }
                    }

                    Spacer()

                    if vm.isGenerating {
                        Button {
                            vm.stopGeneration()
                        } label: {
                            Image(systemName: "stop.fill")
                                .font(.caption.weight(.bold))
                                .foregroundStyle(CloudlessTheme.canvas)
                                .frame(width: 30, height: 30)
                                .background(CloudlessTheme.inkPrimary)
                                .clipShape(Circle())
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                                .padding(.vertical, -7)
                        }
                        .accessibilityLabel("Stop generating")
                    } else {
                        let canSend = !vm.speech.listening && (vm.document != nil || !vm.composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                        Button {
                            vm.sendPrompt()
                        } label: {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(canSend ? CloudlessTheme.canvas : CloudlessTheme.inkMuted)
                                .frame(width: 30, height: 30)
                                .background(canSend ? CloudlessTheme.inkPrimary : CloudlessTheme.surfaceElevated)
                                .clipShape(Circle())
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                                .padding(.vertical, -7)
                        }
                        .disabled(!canSend)
                        .accessibilityLabel("Send message")
                    }
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(CloudlessTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 18, style: .continuous)
                    .stroke(composerFocused ? CloudlessTheme.accent.opacity(0.6) : CloudlessTheme.hairline, lineWidth: 1)
            )
            .padding(.horizontal, 14)
            .padding(.top, 6)
            .padding(.bottom, 10)
        }
        .background(CloudlessTheme.canvas)
    }

    private var modelPickerMenu: some View {
        Menu {
            Button {
                vm.modelSelection = .auto
            } label: {
                Label("Auto (picks best local model)", systemImage: vm.modelSelection == .auto ? "checkmark" : "scope")
            }

            if !vm.installedModelIDs.isEmpty {
                Divider()
                ForEach(MobileCatalog.all.filter { vm.installedModelIDs.contains($0.id) }) { model in
                    Button {
                        vm.modelSelection = .model(model.id)
                    } label: {
                        let selected = vm.modelSelection == .model(model.id)
                        Label("\(model.displayName) (\(model.role.label))", systemImage: selected ? "checkmark" : "cpu")
                    }
                }
            }

            Divider()
            Button {
                vm.showSettings = true
            } label: {
                Label("Manage models & storage…", systemImage: "slider.horizontal.3")
            }
        } label: {
            HStack(spacing: 6) {
                RoleGlyph(role: selectedRole, size: 13)
                Text(vm.modelSelection.displayName)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(CloudlessTheme.inkPrimary)
                Image(systemName: "chevron.down")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(CloudlessTheme.inkMuted)
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(CloudlessTheme.canvas)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(CloudlessTheme.hairline, lineWidth: 1))
        }
        .accessibilityLabel("Model, \(vm.modelSelection.displayName)")
        #if os(macOS)
        .buttonStyle(.plain)
        #endif
    }

    private var selectedRole: ModelRole? {
        switch vm.modelSelection {
        case .auto: return nil
        case .model(let id): return MobileCatalog.model(id: id)?.role
        }
    }
}

/// The actions under a reply once it has stopped.
struct ReplyActions: Equatable {
    let copy: Bool
    let regenerate: Bool

    var any: Bool { copy || regenerate }

    init(content: String, reasoning: String, isLastAssistant: Bool, isStreaming: Bool) {
        copy = !isStreaming && !content.isEmpty
        // A reply stopped while still thinking has no answer to copy but can be asked for again.
        regenerate = !isStreaming && isLastAssistant && !(content.isEmpty && reasoning.isEmpty)
    }
}

/// A chat that ends with the person's question has no reply under it, as when the app was closed
/// before the first word arrived. Offer to ask it again, unless a reply is on its way.
func offersTryAgain(messages: [ChatMessage], isGenerating: Bool) -> Bool {
    !isGenerating && messages.last?.role == .user
}

private struct MessageRow: View {
    let message: ChatMessage
    let speech: LocalSpeech
    let isLastAssistant: Bool
    let isStreaming: Bool
    var isSearching = false
    var showsTryAgain = false
    var picture: URL?
    var pictureStatus: String?
    let onRegenerate: () -> Void

    @State private var showThinking = false
    @State private var copied = false

    var body: some View {
        if message.role == .user {
            // The line is part of the question's row, so opening the chat scrolls it into view too.
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Spacer(minLength: 44)
                    VStack(alignment: .leading, spacing: 8) {
                        if let document = LocalDocument.display(message.content) {
                            DisclosureGroup(document.label) {
                                Text(document.excerpt).font(.callout).foregroundStyle(CloudlessTheme.inkSecondary)
                            }
                            Text(document.question)
                        } else {
                            Text(message.content)
                        }
                    }
                    .font(.body)
                    .foregroundStyle(CloudlessTheme.inkPrimary)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(CloudlessTheme.userBubble)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .textSelection(.enabled)
                }

                if showsTryAgain {
                    HStack(spacing: 6) {
                        Text("No reply was saved.")
                            .font(.caption)
                            .foregroundStyle(CloudlessTheme.inkMuted)
                        Button(action: onRegenerate) {
                            Text("Try again")
                                .font(.caption.weight(.medium))
                                .foregroundStyle(CloudlessTheme.inkPrimary)
                                // At very large text sizes the sentence wraps, so the button keeps its words on one line.
                                .fixedSize(horizontal: true, vertical: false)
                                .frame(minWidth: 44, minHeight: 44)
                                .contentShape(Rectangle())
                                .padding(.vertical, -14)
                        }
                    }
                }
            }
        } else {
            VStack(alignment: .leading, spacing: 10) {
                if !message.reasoning.isEmpty {
                    DisclosureGroup(isExpanded: $showThinking) {
                        Text(message.reasoning)
                            .font(.caption)
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.top, 6)
                    } label: {
                        let sec = Int((message.thinkingSeconds ?? 0).rounded())
                        Text(isStreaming && message.content.isEmpty ? "Thinking…" : "Thought for \(max(1, sec))s")
                            .font(.caption.weight(.medium))
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                    }
                    .tint(CloudlessTheme.inkMuted)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(CloudlessTheme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                }

                if let picture {
                    PictureCard(url: picture, description: message.content)
                }

                if message.content.isEmpty && isStreaming, let pictureStatus {
                    HStack(spacing: 8) {
                        ProgressView().scaleEffect(0.75)
                        Text(pictureStatus)
                            .font(.caption)
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(CloudlessTheme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                } else if message.content.isEmpty && isStreaming {
                    HStack(spacing: 8) {
                        ProgressView().scaleEffect(0.75)
                        Text(isSearching ? "Searching the web for \u{201C}\(message.webQuery ?? "")\u{201D}…" : "Generating locally…")
                            .font(.caption)
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                    }
                } else {
                    let segments = CloudlessChartParser.splitSegments(message.content, isStreaming: isStreaming)
                    ForEach(Array(segments.enumerated()), id: \.offset) { _, segment in
                        switch segment {
                        case .markdown(let text):
                            markdownText(text)
                                .textSelection(.enabled)
                        case .chart(let spec):
                            CloudlessChartView(spec: spec)
                        case .chartBuilding:
                            HStack(spacing: 8) {
                                ProgressView().scaleEffect(0.75)
                                Text("Building chart…")
                                    .font(.caption)
                                    .foregroundStyle(CloudlessTheme.inkSecondary)
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(CloudlessTheme.surface)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        }
                    }
                }

                if let sources = message.sources, !sources.isEmpty, !message.content.isEmpty {
                    WebSourcesList(sources: sources)
                }

                let actions = ReplyActions(
                    content: message.content,
                    reasoning: message.reasoning,
                    isLastAssistant: isLastAssistant,
                    isStreaming: isStreaming
                )
                if actions.any {
                    HStack(spacing: 14) {
                        if actions.copy {
                            let reading = speech.readingID == message.id
                            Button { speech.read(message) } label: {
                                Image(systemName: reading ? "stop.fill" : "speaker.wave.2")
                                    .frame(minWidth: 44, minHeight: 44)
                            }
                            .accessibilityLabel(reading ? "Stop reading" : "Read aloud")
                            Button {
                                Clipboard.copy(message.content)
                                copied = true
                                Task {
                                    try? await Task.sleep(for: .seconds(1.5))
                                    copied = false
                                }
                            } label: {
                                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                                    .font(.caption)
                                    .foregroundStyle(CloudlessTheme.inkMuted)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                                    .padding(.vertical, -15)
                            }
                            .accessibilityLabel("Copy reply")
                        }

                        if let picture, !isStreaming, let image = PlatformImage(contentsOfFile: picture.path) {
                            ShareLink(
                                item: Image(platformImage: image),
                                preview: SharePreview(message.content, image: Image(platformImage: image))
                            ) {
                                Image(systemName: "square.and.arrow.up")
                                    .font(.caption)
                                    .foregroundStyle(CloudlessTheme.inkMuted)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                                    .padding(.vertical, -15)
                            }
                            .accessibilityLabel("Share or save picture")
                        }

                        if actions.regenerate {
                            Button(action: onRegenerate) {
                                Image(systemName: "arrow.clockwise")
                                    .font(.caption)
                                    .foregroundStyle(CloudlessTheme.inkMuted)
                                    .frame(minWidth: 44, minHeight: 44)
                                    .contentShape(Rectangle())
                                    .padding(.vertical, -15)
                            }
                            .accessibilityLabel("Regenerate reply")
                        }

                        if let label = message.modelLabel {
                            Text(label)
                                .font(.caption2)
                                .foregroundStyle(CloudlessTheme.inkMuted)
                        }

                        if let tps = message.tokensPerSecond, tps > 0 {
                            Text("\(Int(tps.rounded())) tok/s")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(CloudlessTheme.inkMuted)
                        }
                    }
                    .padding(.top, 2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    @ViewBuilder
    private func markdownText(_ text: String) -> some View {
        if let attributed = try? AttributedString(
            markdown: text,
            options: AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        ) {
            Text(attributed)
                .font(.body)
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .lineSpacing(3)
        } else {
            Text(text)
                .font(.body)
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .lineSpacing(3)
        }
    }
}

/// The pages a reply's web search found, each one opens in the browser.
/// A picture made on this device, at its own shape and at most the width of the reply.
private struct PictureCard: View {
    let url: URL
    let description: String
    @State private var image: PlatformImage?

    var body: some View {
        Group {
            if let image {
                Image(platformImage: image)
                    .resizable()
                    .aspectRatio(contentMode: .fit)
            } else {
                Rectangle()
                    .fill(CloudlessTheme.surface)
                    .aspectRatio(1, contentMode: .fit)
            }
        }
        .frame(maxWidth: 420)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .accessibilityLabel(description)
        .task(id: url) {
            let path = url.path
            image = await Task.detached { PlatformImage(contentsOfFile: path) }.value
        }
    }
}

private struct WebSourcesList: View {
    let sources: [WebSource]

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label("Sources from the web", systemImage: "globe")
                .font(.caption.weight(.medium))
                .foregroundStyle(CloudlessTheme.inkSecondary)
            ForEach(Array(sources.enumerated()), id: \.offset) { index, source in
                if let url = URL(string: source.url) {
                    Link(destination: url) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text("\(index + 1)")
                                .font(.caption2.monospacedDigit())
                                .foregroundStyle(CloudlessTheme.inkMuted)
                            VStack(alignment: .leading, spacing: 1) {
                                Text(source.title)
                                    .font(.caption)
                                    .foregroundStyle(CloudlessTheme.inkPrimary)
                                    .lineLimit(2)
                                    .multilineTextAlignment(.leading)
                                Text(source.domain)
                                    .font(.caption2)
                                    .foregroundStyle(CloudlessTheme.inkMuted)
                            }
                        }
                        .frame(maxWidth: .infinity, minHeight: 32, alignment: .leading)
                        .contentShape(Rectangle())
                    }
                    .accessibilityLabel("\(source.title), \(source.domain)")
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(CloudlessTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}
