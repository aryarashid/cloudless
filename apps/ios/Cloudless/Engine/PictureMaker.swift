import Foundation
import SwiftUI
#if canImport(ImagePlayground)
import ImagePlayground
#endif

/// Whether this iPhone or iPad can make pictures, and if not, why in plain words.
public enum PhonePictureSupport: Equatable, Sendable {
    case available
    case unavailable(String)

    public var isAvailable: Bool { self == .available }
}

/// A picture request waiting on Apple's Image Playground sheet: which chat and reply it fills.
public struct PendingPicture: Equatable, Sendable {
    public let conversationID: UUID
    public let messageID: UUID
    public let prompt: String
}

/// Makes pictures with Apple's Image Playground, which ships with Apple Intelligence.
/// Nothing is downloaded by Cloudless and nothing leaves the device.
///
/// Pictures go through Apple's Image Playground sheet. `ImageCreator`, the background API, is
/// deprecated in iOS 27 and reports "not supported" there even on Apple Intelligence devices, so
/// Cloudless never creates one. The availability check is a synchronous class property, so
/// nothing about pictures runs at launch.
@MainActor
public enum PictureMaker {
    public static let engineName = "Apple Image Playground"

    static let needsAppleIntelligence = "This device can't make pictures. Cloudless draws them with Apple's Image Playground, which needs Apple Intelligence turned on, on a device that supports it. Cloudless on a Mac or PC can make them."

    /// Whether Image Playground can open here right now. Cheap, so it is asked each time.
    public static func support() -> PhonePictureSupport {
        #if canImport(ImagePlayground)
        if #available(iOS 18.1, *) {
            return ImagePlaygroundViewController.isAvailable ? .available : .unavailable(needsAppleIntelligence)
        }
        #endif
        return .unavailable(needsAppleIntelligence)
    }

    public static func caption(for prompt: String) -> String { "Here's your picture: \(prompt)" }
    public static let cancelledCaption = "No picture was added. Ask again whenever you like."
    public static let savingFailedCaption = "The picture couldn't be saved on this device. Free up some space and ask again."
}

extension View {
    /// Opens Apple's Image Playground for a pending picture request where the system supports it.
    /// The sheet only exists on iOS 18.1 and later; older systems never get a pending request.
    @ViewBuilder
    func pictureSheet(
        pending: PendingPicture?,
        onFinish: @escaping (URL) -> Void,
        onCancel: @escaping () -> Void
    ) -> some View {
        #if canImport(ImagePlayground)
        if #available(iOS 18.1, *) {
            self.imagePlaygroundSheet(
                isPresented: Binding(
                    get: { pending != nil },
                    // A swipe down can close the sheet without calling either handler. Wait a
                    // moment so a picture that was chosen arrives first; cancelling after that
                    // does nothing.
                    set: { shown in
                        if !shown { DispatchQueue.main.asyncAfter(deadline: .now() + 0.6, execute: onCancel) }
                    }
                ),
                concept: pending?.prompt ?? "",
                onCompletion: onFinish,
                onCancellation: onCancel
            )
        } else {
            self
        }
        #else
        self
        #endif
    }
}
