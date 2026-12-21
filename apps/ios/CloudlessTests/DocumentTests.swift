import XCTest
@testable import Cloudless

final class DocumentTests: XCTestCase {
    func testExcerptRoundTrip() throws {
        let text = String(repeating: "😃 Hello 报告 ", count: 300)
        let parts = LocalDocument.split(text, budget: 1200)
        XCTAssertEqual(parts.joined(), text)
        XCTAssertTrue(parts.allSatisfy { $0.utf8.count <= 1200 })
        let excerpt = LocalDocument(name: "notes.txt", parts: parts, index: 1)
        XCTAssertTrue(excerpt.message("Summarize").hasPrefix(LocalDocument.marker))
        let display = try XCTUnwrap(LocalDocument.display(excerpt.message("Summarize")))
        XCTAssertEqual(display.excerpt, parts[1])
        XCTAssertEqual(display.question, "Summarize")
    }

    @MainActor
    func testLocalOnlySurvivesReplayAndFollowUp() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let vm = CloudlessViewModel(store: ChatStore(baseDirectory: root))
        vm.installedModelIDs = [try XCTUnwrap(MobileCatalog.all.first).id]
        vm.settings.webSearchEnabled = true
        vm.document = LocalDocument(name: "source", parts: ["Search the web for this private sentence."])
        vm.composerText = "Draw an image of this."
        vm.sendPrompt()
        XCTAssertNil(vm.document)
        XCTAssertTrue(vm.localDocumentChat)
        XCTAssertNil(vm.pendingPicture)
        XCTAssertNil(vm.activeConversation?.messages.last?.webQuery)
        vm.stopGeneration()
        vm.regenerateLastReply()
        XCTAssertTrue(vm.localDocumentChat)
        XCTAssertNil(vm.activeConversation?.messages.last?.webQuery)
        vm.stopGeneration()
        vm.sendPrompt("Search the web for this", searchOnce: "private")
        XCTAssertNil(vm.activeConversation?.messages.last?.webQuery)
        vm.newChat()
        XCTAssertFalse(vm.localDocumentChat)
    }

    func testBoundedRead() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".txt")
        defer { try? FileManager.default.removeItem(at: url) }
        try Data("Meeting notes".utf8).write(to: url)
        XCTAssertEqual(try LocalDocument.read(url, ramGB: 4).parts, ["Meeting notes"])
        try Data(repeating: 65, count: 256 * 1024 + 1).write(to: url)
        XCTAssertThrowsError(try LocalDocument.read(url, ramGB: 4))
    }
}
