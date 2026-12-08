import Foundation
import UIKit
#if canImport(ImagePlayground)
import ImagePlayground
#endif

/// Whether this iPhone or iPad can make pictures, and if not, why in plain words.
public enum PhonePictureSupport: Equatable, Sendable {
    case available
    case unavailable(String)

    public var isAvailable: Bool { self == .available }
}

public enum PictureMakerError: LocalizedError {
    case unavailable(String)
    case noPicture

    public var errorDescription: String? {
        switch self {
        case .unavailable(let reason): return reason
        case .noPicture: return "No picture came back. Try different words."
        }
    }
}

/// Makes pictures with Apple's on-device Image Playground model, which ships with Apple Intelligence.
/// Nothing is downloaded by Cloudless and nothing leaves the device.
@MainActor
public enum PictureMaker {
    public static let engineName = "Apple Image Playground"

    static let needsAppleIntelligence = "This device can't make pictures. Cloudless draws them with Apple's Image Playground, which needs a device with Apple Intelligence on iOS 18.4 or later. Cloudless on a Mac or PC can make them."

    /// Checks once whether Image Playground can run here.
    public static func support() async -> PhonePictureSupport {
        #if canImport(ImagePlayground)
        if #available(iOS 18.4, *) {
            do {
                let creator = try await ImageCreator()
                return creator.availableStyles.isEmpty ? .unavailable(needsAppleIntelligence) : .available
            } catch {
                return .unavailable(reason(for: error))
            }
        }
        #endif
        return .unavailable(needsAppleIntelligence)
    }

    /// One picture for the prompt, as PNG data.
    public static func makePicture(prompt: String) async throws -> Data {
        #if canImport(ImagePlayground)
        if #available(iOS 18.4, *) {
            let creator: ImageCreator
            do {
                creator = try await ImageCreator()
            } catch {
                throw PictureMakerError.unavailable(reason(for: error))
            }
            let styles = creator.availableStyles
            guard let style = styles.first(where: { $0 == .illustration }) ?? styles.first else {
                throw PictureMakerError.unavailable(needsAppleIntelligence)
            }
            do {
                for try await created in creator.images(for: [.text(prompt)], style: style, limit: 1) {
                    if let data = UIImage(cgImage: created.cgImage).pngData() {
                        return data
                    }
                }
            } catch {
                throw PictureMakerError.unavailable(reason(for: error))
            }
            throw PictureMakerError.noPicture
        }
        #endif
        throw PictureMakerError.unavailable(needsAppleIntelligence)
    }

    #if canImport(ImagePlayground)
    @available(iOS 18.4, *)
    static func reason(for error: Error) -> String {
        guard let error = error as? ImageCreator.Error else {
            return "The picture couldn't be made: \(error.localizedDescription)"
        }
        switch error {
        case .notSupported:
            return needsAppleIntelligence
        case .unavailable:
            return "Image Playground isn't ready yet. Turn on Apple Intelligence in Settings, let it finish downloading, then ask again."
        case .backgroundCreationForbidden:
            return "Pictures can only be made while Cloudless is on screen. Ask again with the app open."
        case .unsupportedLanguage:
            return "Image Playground doesn't understand this language yet. Try the request in English."
        case .creationCancelled:
            return "The picture was stopped before it finished."
        default:
            return "Image Playground couldn't draw that. Try different words."
        }
    }
    #else
    static func reason(for error: Error) -> String { needsAppleIntelligence }
    #endif

    public static func caption(for prompt: String) -> String { "Here's your picture: \(prompt)" }
}
