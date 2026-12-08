import XCTest
@testable import Cloudless

final class PictureTests: XCTestCase {
    private struct IntentCase: Decodable {
        let text: String
        let isImageRequest: Bool
        let imagePrompt: String
    }

    /// The cases desktop's own test checks against its rule, so the phone and the computer agree.
    private func sharedCases() throws -> [IntentCase] {
        let repoRoot = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent() // CloudlessTests
            .deletingLastPathComponent() // ios
            .deletingLastPathComponent() // apps
            .deletingLastPathComponent()
        let file = repoRoot.appendingPathComponent("packages/shared/fixtures/image-intent-cases.json")
        return try JSONDecoder().decode([IntentCase].self, from: Data(contentsOf: file))
    }

    func testMatchesTheDesktopRuleOnEverySharedCase() throws {
        let cases = try sharedCases()
        XCTAssertGreaterThan(cases.count, 60)
        for item in cases {
            let intent = ImageIntentDetector.detect(item.text)
            XCTAssertEqual(intent.isImageRequest, item.isImageRequest, item.text)
            XCTAssertEqual(intent.imagePrompt, item.imagePrompt, item.text)
        }
    }

    func testTheBeachRequestFromTheScreenshotIsAPictureRequest() {
        let intent = ImageIntentDetector.detect("Can you make an image of a beach")
        XCTAssertTrue(intent.isImageRequest)
        XCTAssertEqual(intent.imagePrompt, "a beach")
        XCTAssertFalse(ImageIntentDetector.detect("What can we make?").isImageRequest)
    }

    func testOlderChatsWithoutPicturesStillLoad() throws {
        let old = #"{"id":"6B1C1F0E-0F4E-4C55-9B0B-3D3E0C3A5A11","role":"assistant","content":"Hi","reasoning":"","createdAt":0}"#
        let message = try JSONDecoder().decode(ChatMessage.self, from: Data(old.utf8))
        XCTAssertNil(message.pictureFile)
        var withPicture = message
        withPicture.pictureFile = "a.png"
        let round = try JSONDecoder().decode(ChatMessage.self, from: JSONEncoder().encode(withPicture))
        XCTAssertEqual(round.pictureFile, "a.png")
    }

    @MainActor
    func testPicturesAreSavedInsideTheStoreAndDeletedWithTheirChat() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-picture-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = ChatStore(baseDirectory: tmp)
        let id = UUID()
        let name = try store.savePicture(Data([0x89, 0x50, 0x4E, 0x47]), for: id)
        let url = try XCTUnwrap(store.pictureURL(named: name))
        XCTAssertTrue(FileManager.default.fileExists(atPath: url.path))
        XCTAssertNil(store.pictureURL(named: "../conversations.json"))
        XCTAssertNil(store.pictureURL(named: ".hidden"))

        store.deletePictures(of: [ChatMessage(id: id, role: .assistant, content: "Here", pictureFile: name)])
        XCTAssertFalse(FileManager.default.fileExists(atPath: url.path))
    }

    func testTheChatModelIsToldWhetherPicturesWork() {
        XCTAssertTrue(picturePromptLine(true).contains("Never offer code"))
        XCTAssertTrue(picturePromptLine(false).contains("can't make pictures"))
        XCTAssertEqual(picturePromptLine(nil), "")
    }
}
