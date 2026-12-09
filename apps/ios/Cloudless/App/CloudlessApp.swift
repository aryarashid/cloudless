import SwiftUI

@main
public struct CloudlessApp: App {
    @State private var viewModel = CloudlessViewModel()

    public init() {}

    public var body: some Scene {
        WindowGroup {
            ChatView(vm: viewModel)
                .preferredColorScheme(CloudlessTheme.colorScheme(for: viewModel.settings.appearance))
                #if os(macOS)
                .frame(minWidth: 720, minHeight: 520)
                // Match the iPhone and iPad look: no bordered Mac fields or push buttons, and the
                // chat title in the toolbar's center instead of the window title.
                .textFieldStyle(.plain)
                .buttonStyle(.borderless)
                .menuStyle(.button)
                .menuIndicator(.hidden)
                .hidingWindowTitle()
                #endif
        }
        #if os(macOS)
        .defaultSize(width: 1180, height: 780)
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("New Chat") { viewModel.newChat() }
                    .keyboardShortcut("n")
            }
            CommandGroup(replacing: .appSettings) {
                Button("Settings…") { viewModel.showSettings = true }
                    .keyboardShortcut(",")
            }
        }
        #endif
    }
}
