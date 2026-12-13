import SwiftUI

/// The list of saved chats: the slide-out drawer on iPhone and the sidebar on iPad.
struct ConversationList: View {
    @Bindable var vm: CloudlessViewModel
    @FocusState.Binding var searchFocused: Bool
    /// Called after a chat is picked or started, so the drawer can close. The iPad sidebar stays.
    var onDone: () -> Void = {}

    var body: some View {
        VStack(spacing: 0) {
            header
            searchField
                .padding(.horizontal, 16)
                .padding(.bottom, 8)

            if vm.filteredConversations.isEmpty {
                emptyState
            } else {
                list
            }

            Divider().overlay(CloudlessTheme.hairline)
            settingsRow
        }
        .background(CloudlessTheme.surface.ignoresSafeArea())
    }

    private var header: some View {
        HStack(spacing: 10) {
            BrandMark(size: 22)
            Text("Cloudless")
                .font(.system(.title3, weight: .semibold))
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .accessibilityAddTraits(.isHeader)
            Spacer()
            Button {
                vm.newChat()
                onDone()
            } label: {
                Image(systemName: "square.and.pencil")
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(CloudlessTheme.inkPrimary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("New chat")
        }
        .padding(.leading, 18)
        .padding(.trailing, 8)
        .padding(.top, 6)
        .padding(.bottom, 4)
    }

    private var searchField: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.subheadline)
                .foregroundStyle(CloudlessTheme.inkMuted)
                .accessibilityHidden(true)
            TextField("Search chats", text: $vm.searchQuery)
                .font(.subheadline)
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .noAutocapitalization()
                .autocorrectionDisabled()
                .submitLabel(.search)
                .focused($searchFocused)
            if !vm.searchQuery.isEmpty {
                Button {
                    vm.searchQuery = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(CloudlessTheme.inkMuted)
                }
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.horizontal, 12)
        .frame(minHeight: 40)
        .background(CloudlessTheme.surfaceElevated)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private var list: some View {
        List {
            ForEach(ConversationGroup.grouped(vm.filteredConversations)) { group in
                Section {
                    ForEach(group.conversations) { conv in
                        row(conv)
                    }
                } header: {
                    Text(group.title)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CloudlessTheme.inkMuted)
                        .textCase(nil)
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
        .scrollDismissesKeyboard(.immediately)
        .environment(\.defaultMinListRowHeight, 44)
    }

    private func row(_ conv: Conversation) -> some View {
        let selected = conv.id == vm.activeConversationID
        return Button {
            searchFocused = false
            vm.selectConversation(conv.id)
            onDone()
        } label: {
            Text(conv.title)
                .font(.subheadline.weight(selected ? .semibold : .regular))
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .lineLimit(1)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(selected ? CloudlessTheme.surfaceElevated : Color.clear)
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .listRowInsets(EdgeInsets(top: 1, leading: 8, bottom: 1, trailing: 8))
        .listRowBackground(Color.clear)
        .listRowSeparator(.hidden)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .swipeActions(edge: .trailing) {
            Button(role: .destructive) {
                vm.deleteConversation(conv.id)
            } label: {
                Label("Delete", systemImage: "trash")
            }
        }
        .contextMenu {
            Button(role: .destructive) {
                vm.deleteConversation(conv.id)
            } label: {
                Label("Delete chat", systemImage: "trash")
            }
        }
    }

    private var emptyState: some View {
        VStack(spacing: 8) {
            Spacer()
            Image(systemName: vm.searchQuery.isEmpty ? "bubble.left.and.bubble.right" : "magnifyingglass")
                .font(.title2)
                .foregroundStyle(CloudlessTheme.inkMuted)
                .accessibilityHidden(true)
            Text(vm.searchQuery.isEmpty ? "No chats yet" : "No matches")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(CloudlessTheme.inkPrimary)
            Text(vm.searchQuery.isEmpty ? "Your chats are saved privately on this device." : "Try a different word.")
                .font(.caption)
                .foregroundStyle(CloudlessTheme.inkSecondary)
                .multilineTextAlignment(.center)
            Spacer()
        }
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity)
    }

    private var settingsRow: some View {
        Button {
            searchFocused = false
            onDone()
            vm.showSettings = true
        } label: {
            HStack(spacing: 12) {
                Image(systemName: "slider.horizontal.3")
                    .font(.system(size: 16, weight: .medium))
                    .frame(width: 22)
                Text("Settings")
                    .font(.subheadline.weight(.medium))
                Spacer()
                Text(vm.installedModelIDs.isEmpty ? "No model yet" : "\(vm.installedModelIDs.count) local \(vm.installedModelIDs.count == 1 ? "model" : "models")")
                    .font(.caption)
                    .foregroundStyle(CloudlessTheme.inkMuted)
            }
            .foregroundStyle(CloudlessTheme.inkPrimary)
            .padding(.horizontal, 20)
            .frame(minHeight: 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// Chats bucketed by when they were last used, newest first.
struct ConversationGroup: Identifiable {
    let title: String
    let conversations: [Conversation]
    var id: String { title }

    static func grouped(_ conversations: [Conversation], now: Date = Date(), calendar: Calendar = .current) -> [ConversationGroup] {
        let startOfToday = calendar.startOfDay(for: now)
        let startOfYesterday = calendar.date(byAdding: .day, value: -1, to: startOfToday) ?? startOfToday
        let weekAgo = calendar.date(byAdding: .day, value: -7, to: startOfToday) ?? startOfToday
        let monthAgo = calendar.date(byAdding: .day, value: -30, to: startOfToday) ?? startOfToday

        var buckets: [(String, [Conversation])] = [
            ("Today", []), ("Yesterday", []), ("Previous 7 days", []), ("Previous 30 days", []), ("Older", []),
        ]
        for conv in conversations.sorted(by: { $0.updatedAt > $1.updatedAt }) {
            let index: Int
            switch conv.updatedAt {
            case startOfToday...: index = 0
            case startOfYesterday...: index = 1
            case weekAgo...: index = 2
            case monthAgo...: index = 3
            default: index = 4
            }
            buckets[index].1.append(conv)
        }
        return buckets.filter { !$0.1.isEmpty }.map { ConversationGroup(title: $0.0, conversations: $0.1) }
    }
}
