import Foundation
import Observation

@MainActor
@Observable
final class AppReviewPromptManager {
    // All windows share one launch. Only a reply earned before this process started
    // can satisfy the previous-session requirement.
    static let shared: AppReviewPromptManager? = {
        #if DEBUG || targetEnvironment(simulator)
        return nil
        #else
        let process = ProcessInfo.processInfo
        guard process.environment["XCODE_RUNNING_FOR_PREVIEWS"] != "1",
              !process.environment.keys.contains(where: { $0.hasPrefix("XCTest") }),
              !process.arguments.contains("-ui-testing"),
              let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              !version.isEmpty else { return nil }
        #if os(macOS)
        guard let receipt = Bundle.main.appStoreReceiptURL,
              FileManager.default.fileExists(atPath: receipt.path) else { return nil }
        #endif
        return AppReviewPromptManager(defaults: .standard, version: version)
        #endif
    }()

    private let defaults: UserDefaults
    private let version: String
    private let hadReplyBeforeLaunch: Bool
    private let now: () -> Date
    private(set) var candidate: UUID?

    init(defaults: UserDefaults, version: String, now: @escaping () -> Date = Date.init) {
        self.defaults = defaults
        self.version = version
        self.now = now
        hadReplyBeforeLaunch = defaults.integer(forKey: "review.completedReplies") > 0
    }

    func cancelPendingRequest() {
        candidate = nil
    }

    func finishedReply(_ reply: ChatMessage, cancelled: Bool, failed: Bool) {
        candidate = nil
        guard !cancelled, !failed, reply.role == .assistant,
              !reply.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }

        let count = defaults.integer(forKey: "review.completedReplies")
        if count < 3 { defaults.set(count + 1, forKey: "review.completedReplies") }
        if count >= 2 && hadReplyBeforeLaunch && canRequest {
            candidate = reply.id
        }
    }

    private var requests: [String: Date] {
        defaults.dictionary(forKey: "review.requestsByVersion") as? [String: Date] ?? [:]
    }

    private var canRequest: Bool {
        let history = requests
        guard history[version] == nil else { return false }
        guard let latest = history.values.max() else { return true }
        return now().timeIntervalSince(latest) >= 90 * 24 * 60 * 60
    }

    func requestAfterDwell(for replyID: UUID, dwell: Duration = .seconds(3),
                           isQuiet: () -> Bool, request: () -> Void) async {
        guard candidate == replyID, isQuiet() else { return }
        do { try await Task.sleep(for: dwell) } catch { return }
        guard !Task.isCancelled, candidate == replyID, isQuiet(), canRequest else { return }

        // StoreKit decides whether to show anything. Spend the allowance on the
        // request itself, before calling out or letting another window claim it.
        var history = requests
        history[version] = now()
        defaults.set(history, forKey: "review.requestsByVersion")
        candidate = nil
        request()
    }
}
