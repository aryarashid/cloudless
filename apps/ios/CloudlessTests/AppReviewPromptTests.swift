import XCTest
@testable import Cloudless

@MainActor
final class AppReviewPromptTests: XCTestCase {
    private func isolatedDefaults() -> UserDefaults {
        let suite = "AppReviewPromptTests.\(UUID())"
        let defaults = UserDefaults(suiteName: suite)!
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        return defaults
    }

    @discardableResult
    private func answer(_ manager: AppReviewPromptManager) -> UUID {
        let reply = ChatMessage(role: .assistant, content: "A local answer")
        manager.finishedReply(reply, cancelled: false, failed: false)
        return reply.id
    }

    private func returningUser(_ defaults: UserDefaults, version: String = "1", now: @escaping () -> Date = Date.init) -> AppReviewPromptManager {
        let first = AppReviewPromptManager(defaults: defaults, version: version, now: now)
        answer(first)
        answer(first)
        return AppReviewPromptManager(defaults: defaults, version: version, now: now)
    }

    func testFirstProductiveLaunchCannotRequestEvenAfterFourReplies() {
        let defaults = isolatedDefaults()
        _ = AppReviewPromptManager(defaults: defaults, version: "1") // Empty launch.
        let manager = AppReviewPromptManager(defaults: defaults, version: "1")
        for _ in 0..<4 {
            answer(manager)
            XCTAssertNil(manager.candidate)
        }
    }

    func testThirdSuccessfulReplyAcrossTwoLaunchesQualifies() {
        let defaults = isolatedDefaults()
        let first = AppReviewPromptManager(defaults: defaults, version: "1")
        answer(first)
        let second = AppReviewPromptManager(defaults: defaults, version: "1")
        answer(second)
        XCTAssertNil(second.candidate)
        let id = answer(second)
        XCTAssertEqual(second.candidate, id)
    }

    func testPartialFailedCancelledBlankAndReasoningOnlyRepliesDoNotCount() {
        let defaults = isolatedDefaults()
        let first = AppReviewPromptManager(defaults: defaults, version: "1")
        let partial = ChatMessage(role: .assistant, content: "partial")
        first.finishedReply(partial, cancelled: true, failed: false)
        first.finishedReply(partial, cancelled: false, failed: true)
        first.finishedReply(ChatMessage(role: .assistant, content: " \n"), cancelled: false, failed: false)
        first.finishedReply(ChatMessage(role: .assistant, content: "", reasoning: "thinking"), cancelled: false, failed: false)
        let next = AppReviewPromptManager(defaults: defaults, version: "1")
        for _ in 0..<3 { answer(next) }
        XCTAssertNil(next.candidate)
        let returning = AppReviewPromptManager(defaults: defaults, version: "1")
        returning.finishedReply(partial, cancelled: false, failed: true)
        XCTAssertNil(returning.candidate)
        let id = answer(returning)
        XCTAssertEqual(returning.candidate, id)
    }

    func testVersionAndNinetyDayLimitsSurviveRelaunchAndDowngrade() async {
        let defaults = isolatedDefaults()
        var date = Date()
        let one = returningUser(defaults, now: { date })
        var calls = 0
        await one.requestAfterDwell(for: answer(one), dwell: .zero, isQuiet: { true }) { calls += 1 }
        XCTAssertEqual(calls, 1)
        date.addTimeInterval(90 * 86_400 - 1)
        let two = AppReviewPromptManager(defaults: defaults, version: "2", now: { date })
        answer(two)
        XCTAssertNil(two.candidate)
        date.addTimeInterval(1)
        await two.requestAfterDwell(for: answer(two), dwell: .zero, isQuiet: { true }) { calls += 1 }
        XCTAssertEqual(calls, 2)
        date.addTimeInterval(100 * 86_400)
        for version in ["1", "2"] {
            let old = AppReviewPromptManager(defaults: defaults, version: version, now: { date })
            answer(old)
            XCTAssertNil(old.candidate)
        }
    }

    func testDwellRechecksQuietAndAbandonsCancelledOrReplacedReply() async {
        let manager = returningUser(isolatedDefaults())
        let id = answer(manager)
        var quietChecks = 0
        await manager.requestAfterDwell(for: id, dwell: .zero) {
            quietChecks += 1
            return quietChecks == 1
        } request: { XCTFail("User started typing during the dwell") }
        XCTAssertEqual(quietChecks, 2)
        let started = expectation(description: "Entered dwell")
        let waiter = Task {
            await manager.requestAfterDwell(for: id, dwell: .seconds(30)) {
                started.fulfill()
                return true
            } request: { XCTFail("View task was cancelled") }
        }
        await fulfillment(of: [started], timeout: 2)
        waiter.cancel()
        await waiter.value

        manager.cancelPendingRequest()
        let newID = answer(manager)
        await manager.requestAfterDwell(for: id, dwell: .zero, isQuiet: { true }) { XCTFail("Stale reply") }
        var calls = 0
        let requestFromWindow = { @MainActor in
            await manager.requestAfterDwell(for: newID, dwell: .zero, isQuiet: { true }) { calls += 1 }
        }
        let firstWindow = Task { await requestFromWindow() }
        let secondWindow = Task { await requestFromWindow() }
        await firstWindow.value
        await secondWindow.value
        XCTAssertEqual(calls, 1)
    }

    func testHostedAppDisablesTheLiveStoreKitPath() {
        XCTAssertNil(AppReviewPromptManager.shared)
    }
}
