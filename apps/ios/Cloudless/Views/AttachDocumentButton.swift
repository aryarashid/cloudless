import SwiftUI
import UniformTypeIdentifiers

struct AttachDocumentButton: View {
    let vm: CloudlessViewModel
    @State private var picking = false
    @State private var loading = false
    @State private var preview: LocalDocument?

    var body: some View {
        Button { picking = true } label: {
            Group {
                if loading { ProgressView() } else { Image(systemName: "paperclip") }
            }
            .frame(minWidth: 44, minHeight: 44)
        }
        .accessibilityLabel("Attach a local document")
        .disabled(loading || vm.speech.listening)
        .fileImporter(isPresented: $picking, allowedContentTypes: [.plainText, .pdf, .commaSeparatedText, UTType(filenameExtension: "md") ?? .plainText]) { result in
            let chatID = vm.activeConversationID
            let ram = vm.hardware.totalMemoryGB
            loading = true
            Task {
                defer { loading = false }
                do {
                    let url = try result.get()
                    let doc = try await Task.detached(priority: .userInitiated) {
                        try LocalDocument.read(url, ramGB: ram)
                    }.value
                    if vm.activeConversationID == chatID { preview = doc }
                } catch {
                    if vm.activeConversationID == chatID { vm.activeGenerationError = error.localizedDescription }
                }
            }
        }
        .sheet(item: $preview) { document in
            DocumentPreview(document: document) { vm.document = $0 }
        }
    }
}

private struct DocumentPreview: View {
    @State var document: LocalDocument
    let attach: (LocalDocument) -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading) {
                Text("Only the selected text is saved in chat. Web search stays off for this chat.")
                    .font(.callout).foregroundStyle(.secondary)
                if document.parts.count > 1 {
                    Stepper("Part \(document.index + 1) of \(document.parts.count)",
                            value: $document.index, in: 0...(document.parts.count - 1))
                }
                ScrollView {
                    Text(document.parts[document.index]).textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .id(document.index)
            }
            .padding()
            .navigationTitle(document.name)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Attach") { attach(document); dismiss() } }
            }
        }
    }
}
