import SwiftUI

@main
public struct CloudlessApp: App {
    @State private var viewModel = CloudlessViewModel()

    public init() {}

    public var body: some Scene {
        WindowGroup {
            ChatView(vm: viewModel)
                .preferredColorScheme(CloudlessTheme.colorScheme(for: viewModel.settings.appearance))
        }
    }
}
