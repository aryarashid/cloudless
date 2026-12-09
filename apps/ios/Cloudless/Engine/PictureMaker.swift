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
/// Cloudless never creates one. The availability check is a synchronous class property, asked
/// only when Settings shows it or someone asks for a picture, never at launch.
@MainActor
public enum PictureMaker {
    public static let engineName = "Apple Image Playground"

    #if os(macOS)
    static let needsAppleIntelligence = "This Mac can't make pictures. Cloudless draws them with Apple's Image Playground, which needs Apple Intelligence turned on, on an Apple silicon Mac with macOS 15.2 or later."
    #else
    static let needsAppleIntelligence = "This device can't make pictures. Cloudless draws them with Apple's Image Playground, which needs Apple Intelligence turned on, on a device that supports it. Cloudless on a Mac or PC can make them."
    #endif

    /// Whether Image Playground can open here right now. Cheap, so it is asked each time.
    public static func support() -> PhonePictureSupport {
        #if canImport(ImagePlayground)
        if #available(iOS 18.1, macOS 15.1, *) {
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
    /// Opens Apple's Image Playground with an idea where the system supports it.
    /// The sheet only exists on iOS 18.1 and later; older systems never ask for it.
    @ViewBuilder
    func pictureSheet(
        isPresented: Binding<Bool>,
        prompt: String,
        onFinish: @escaping (URL) -> Void,
        onCancel: @escaping () -> Void
    ) -> some View {
        #if canImport(ImagePlayground)
        if #available(iOS 18.1, macOS 15.1, *) {
            self.imagePlaygroundSheet(
                isPresented: isPresented,
                concept: prompt,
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
