import SwiftUI
#if canImport(UIKit)
import UIKit
#else
import AppKit
#endif

public enum CloudlessTheme {
    private static func dynamic(light: UInt32, dark: UInt32) -> Color {
        func components(_ hex: UInt32) -> (CGFloat, CGFloat, CGFloat) {
            (CGFloat((hex >> 16) & 0xFF) / 255.0, CGFloat((hex >> 8) & 0xFF) / 255.0, CGFloat(hex & 0xFF) / 255.0)
        }
        #if canImport(UIKit)
        return Color(UIColor { traits in
            let (r, g, b) = components(traits.userInterfaceStyle == .dark ? dark : light)
            return UIColor(red: r, green: g, blue: b, alpha: 1.0)
        })
        #else
        return Color(NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            let (r, g, b) = components(isDark ? dark : light)
            return NSColor(srgbRed: r, green: g, blue: b, alpha: 1.0)
        })
        #endif
    }

    public static let canvas = dynamic(light: 0xFFFFFF, dark: 0x0B0B0D)
    public static let surface = dynamic(light: 0xF7F7F8, dark: 0x131316)
    public static let surfaceElevated = dynamic(light: 0xF1F2F4, dark: 0x1B1B20)
    public static let hairline = dynamic(light: 0xE6E7EB, dark: 0x26272E)
    public static let inkPrimary = dynamic(light: 0x141518, dark: 0xF3F4F6)
    public static let inkSecondary = dynamic(light: 0x5B5F6B, dark: 0x9CA0AE)
    /// Small captions. At least 4.5:1 on canvas, surface and list rows, including the lighter
    /// rows of a sheet in dark mode.
    public static let inkMuted = dynamic(light: 0x696E7C, dark: 0x9095A4)
    public static let accent = dynamic(light: 0x1D4ED8, dark: 0x60A5FA)
    /// Brand mark, bars and icons. Too pale for text in light mode; use `warningText` for that.
    public static let sunGold = dynamic(light: 0xD48B22, dark: 0xE5AA47)
    public static let warningText = dynamic(light: 0x8F5A0A, dark: 0xE5AA47)
    public static let userBubble = dynamic(light: 0xEFF1F5, dark: 0x1E2028)
    public static let chartCobalt = dynamic(light: 0x1E3A8A, dark: 0x60A5FA)
    public static let chartAmber = dynamic(light: 0xB45309, dark: 0xF59E0B)
    public static let chartSlate = dynamic(light: 0x475569, dark: 0x94A3B8)
    public static let chartTeal = dynamic(light: 0x0F766E, dark: 0x2DD4BF)

    public static func colorScheme(for pref: AppearancePreference) -> ColorScheme? {
        switch pref {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }
}

/// Handcrafted Sun + Horizon brand mark matching Cloudless Desktop.
public struct BrandMark: View {
    public var size: CGFloat = 20

    public init(size: CGFloat = 20) {
        self.size = size
    }

    public var body: some View {
        Canvas { ctx, canvasSize in
            let s = min(canvasSize.width, canvasSize.height)
            let sunRadius = s * 0.19
            let sunCenter = CGPoint(x: s * 0.5, y: s * 0.34)
            let sunRect = CGRect(
                x: sunCenter.x - sunRadius,
                y: sunCenter.y - sunRadius,
                width: sunRadius * 2,
                height: sunRadius * 2
            )
            ctx.fill(Path(ellipseIn: sunRect), with: .color(CloudlessTheme.sunGold))

            var horizon = Path()
            let y = s * 0.72
            horizon.move(to: CGPoint(x: s * 0.14, y: y))
            horizon.addLine(to: CGPoint(x: s * 0.86, y: y))
            ctx.stroke(
                horizon,
                with: .color(CloudlessTheme.inkPrimary),
                style: StrokeStyle(lineWidth: max(1.5, s * 0.095), lineCap: .round)
            )
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Stepped-bar role glyph matching Cloudless Desktop (1 bar = Fast, 2 = Balanced, 3 = Smart).
public struct RoleGlyph: View {
    public let role: ModelRole?
    public var size: CGFloat = 14

    public init(role: ModelRole?, size: CGFloat = 14) {
        self.role = role
        self.size = size
    }

    public var body: some View {
        if let role {
            HStack(alignment: .bottom, spacing: 1.8) {
                ForEach(0..<3, id: \.self) { idx in
                    let heights: [CGFloat] = [0.42, 0.70, 1.0]
                    RoundedRectangle(cornerRadius: 1, style: .continuous)
                        .fill(idx < role.barCount ? CloudlessTheme.inkPrimary : CloudlessTheme.inkMuted.opacity(0.28))
                        .frame(width: max(2.2, size * 0.18), height: size * heights[idx])
                }
            }
            .frame(width: size, height: size, alignment: .bottom)
            .accessibilityHidden(true)
        } else {
            // Auto compass/target dot
            ZStack {
                Circle()
                    .stroke(CloudlessTheme.accent, lineWidth: 1.4)
                    .frame(width: size * 0.78, height: size * 0.78)
                Circle()
                    .fill(CloudlessTheme.accent)
                    .frame(width: size * 0.28, height: size * 0.28)
            }
            .frame(width: size, height: size)
            .accessibilityHidden(true)
        }
    }
}
