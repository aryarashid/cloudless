import Foundation

public enum ModelRole: String, Codable, CaseIterable, Sendable {
    case fast
    case balanced
    case smart

    public var label: String {
        switch self {
        case .fast: return "Fast"
        case .balanced: return "Balanced"
        case .smart: return "Smart"
        }
    }

    public var barCount: Int {
        switch self {
        case .fast: return 1
        case .balanced: return 2
        case .smart: return 3
        }
    }
}

public enum ModelSelection: Hashable, Codable, Sendable {
    case auto
    case model(String)

    public var displayName: String {
        switch self {
        case .auto:
            return "Auto"
        case .model(let id):
            return MobileCatalog.model(id: id)?.shortName ?? id
        }
    }
}

public struct MobileModelDefinition: Identifiable, Hashable, Sendable {
    public let id: String
    public let displayName: String
    public let shortName: String
    public let family: String
    public let role: ModelRole
    public let tagline: String
    public let description: String
    public let parameterLabel: String
    public let quantization: String
    public let minRamGB: Int
    public let recommendedRamGB: Int
    public let sizeBytes: Int64
    public let contextLength: Int
    public let hfRepo: String
    public let hfFile: String
    public let hfRevision: String
    public let sha256: String

    public var downloadURL: URL {
        URL(string: "https://huggingface.co/\(hfRepo)/resolve/\(hfRevision)/\(hfFile)")!
    }

    public var formattedSize: String {
        formatBytes(sizeBytes)
    }
}

public enum MobileCatalog {
    /// Curated on-device GGUF catalog sharing exact pinned 40-char Hugging Face
    /// revisions and verified SHA-256 digests with Cloudless Desktop.
    public static let all: [MobileModelDefinition] = [
        MobileModelDefinition(
            id: "qwen3.5-0.8b",
            displayName: "Qwen 3.5 Mini",
            shortName: "Mini",
            family: "Qwen",
            role: .fast,
            tagline: "Instant replies on any iPhone, iPad or Mac.",
            description: "Compact 0.8B model that loads in seconds and stays responsive on every iPhone, iPad or Mac with 4 GB RAM or more.",
            parameterLabel: "0.8B",
            quantization: "Q4_K_M",
            minRamGB: 4,
            recommendedRamGB: 6,
            sizeBytes: 532_517_120,
            contextLength: 4096,
            hfRepo: "unsloth/Qwen3.5-0.8B-GGUF",
            hfFile: "Qwen3.5-0.8B-Q4_K_M.gguf",
            hfRevision: "6ab461498e2023f6e3c1baea90a8f0fe38ab64d0",
            sha256: "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517"
        ),
        MobileModelDefinition(
            id: "qwen3.5-2b",
            displayName: "Qwen 3.5 Swift",
            shortName: "Swift",
            family: "Qwen",
            role: .fast,
            tagline: "Snappy everyday assistant for 6 GB+ devices.",
            description: "Balanced speed and clarity for daily writing, summaries, and quick step-by-step reasoning.",
            parameterLabel: "2B",
            quantization: "Q4_K_M",
            minRamGB: 6,
            recommendedRamGB: 8,
            sizeBytes: 1_280_835_840,
            contextLength: 4096,
            hfRepo: "unsloth/Qwen3.5-2B-GGUF",
            hfFile: "Qwen3.5-2B-Q4_K_M.gguf",
            hfRevision: "f6d5376be1edb4d416d56da11e5397a961aca8ae",
            sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223"
        ),
        MobileModelDefinition(
            id: "qwen3.5-4b",
            displayName: "Qwen 3.5 Everyday",
            shortName: "Everyday",
            family: "Qwen",
            role: .smart,
            tagline: "Deep reasoning for code, math, and analysis.",
            description: "A capable 4B model that reasons step-by-step on modern 8 GB iPhones, Apple silicon iPads and Macs.",
            parameterLabel: "4B",
            quantization: "Q4_K_M",
            minRamGB: 8,
            recommendedRamGB: 8,
            sizeBytes: 2_740_937_888,
            contextLength: 8192,
            hfRepo: "unsloth/Qwen3.5-4B-GGUF",
            hfFile: "Qwen3.5-4B-Q4_K_M.gguf",
            hfRevision: "e87f176479d0855a907a41277aca2f8ee7a09523",
            sha256: "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4"
        ),
        MobileModelDefinition(
            id: "gemma4-e2b",
            displayName: "Gemma 4 Light",
            shortName: "Gemma Light",
            family: "Gemma",
            role: .balanced,
            tagline: "Natural writing and clear explanations.",
            description: "Google's compact Gemma 4 model tuned for warm prose, multilingual clarity, and structured answers.",
            parameterLabel: "E2B",
            quantization: "Q4_K_M",
            minRamGB: 6,
            recommendedRamGB: 8,
            sizeBytes: 3_106_738_272,
            contextLength: 4096,
            hfRepo: "unsloth/gemma-4-E2B-it-GGUF",
            hfFile: "gemma-4-E2B-it-Q4_K_M.gguf",
            hfRevision: "0314792d7f1f7e229411f620751375812bb9faf2",
            sha256: "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8"
        ),
    ]

    public static func model(id: String) -> MobileModelDefinition? {
        all.first { $0.id == id }
    }

    public static func recommendedModelIDs(ramGB: Int) -> [String] {
        if ramGB >= 8 {
            return ["qwen3.5-2b", "qwen3.5-4b"]
        } else if ramGB >= 6 {
            return ["qwen3.5-0.8b", "qwen3.5-2b"]
        } else {
            return ["qwen3.5-0.8b"]
        }
    }

    public static func defaultStarterModel(ramGB: Int) -> MobileModelDefinition {
        if ramGB >= 6, let swift = model(id: "qwen3.5-2b") {
            return swift
        }
        return all[0]
    }

    /// Distinguishes the single best first download from secondary device-suited models.
    public static func recommendationLabel(for modelID: String, ramGB: Int) -> String? {
        if modelID == defaultStarterModel(ramGB: ramGB).id {
            return "Best first download"
        }
        guard recommendedModelIDs(ramGB: ramGB).contains(modelID) else { return nil }
        switch modelID {
        case "qwen3.5-4b": return "Deep reasoning"
        case "qwen3.5-0.8b": return "Smallest & fastest"
        default: return "Recommended"
        }
    }
}

public struct DeviceHardwareInfo: Sendable {
    public let totalMemoryGB: Int
    public let freeDiskBytes: Int64
    public let isSimulator: Bool
    public let engineLabel: String

    public static func current() -> DeviceHardwareInfo {
        let bytes = ProcessInfo.processInfo.physicalMemory
        let gb = max(4, Int((Double(bytes) / 1_073_741_824.0).rounded()))
        let free = (try? URL(fileURLWithPath: NSHomeDirectory())
            .resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
            .volumeAvailableCapacityForImportantUsage) ?? 0
        #if targetEnvironment(simulator)
        let sim = true
        let label = "Simulator (Apple Metal on device)"
        #else
        let sim = false
        let label = "llama.cpp b12973 (Apple Metal)"
        #endif
        return DeviceHardwareInfo(
            totalMemoryGB: gb,
            freeDiskBytes: free,
            isSimulator: sim,
            engineLabel: label
        )
    }
}

public struct PromptRouteDecision: Equatable, Sendable {
    public let role: ModelRole
    public let enableThinking: Bool
    public let wantsChart: Bool
    public let reason: String
}

public enum PromptRouter {
    private static let reasoningHints = [
        "prove", "proof", "algorithm", "complexity", "debug", "refactor", "architecture",
        "derive", "calculate", "equation", "integral", "probability", "step by step",
        "compare", "tradeoff", "trade-off", "analyze", "analyse", "sql", "regex",
        "typescript", "swift", "kotlin", "python", "rust", "bug", "error", "fix",
        "swiftui", "mysql", "postgresql", "sqlite",
        "nosql", "regexp", "debugger", "buggy", "bugfix",
        "hotfix", "fixme", "fixup", "sqlalchemy", "psql", "swiftdata", "rustc", "pythonic",
        "proven", "disprove", "analyzer", "analyser", "algorithmic", "recalculate",
        "rustup", "rustfmt", "kotlinx", "mysqli", "mysqldump", "mssql", "xdebug", "pythonpath",
        "ipython", "micropython", "cpython", "swiftlint"
    ]

    private static let chartVerbs = [
        "plot", "chart", "graph", "visualize", "visualise", "bar chart",
        "line chart", "donut chart", "area chart", "kpi", "scatterplot", "boxplot",
        "barchart", "linechart", "piechart", "subplot", "ggplot",
        "graphique", "graphe", "barplot", "lineplot"
    ]

    private static let proseOverrideHints = [
        "thank-you note", "thank you note", "email", "letter", "poem", "what is a ",
        "explain what a ", "define "
    ]

    /// Matches a hint only as a whole word or phrase, with a common ending such as "s", "ed" or "ing".
    /// A plain substring test read "paragraph" as "graph" and "trust" as "rust".
    /// Only a Latin letter on either side blocks a match, so "python3" and a hint beside Chinese text still count.
    /// Accented letters block too: "Bugün" is Turkish for "today", not a bug.
    /// A hint that ends in "e" drops it before "ing", so "prove" is also matched as "proving".
    private static func wholeWordPattern(_ hints: [String]) -> String {
        let withoutE = hints.filter { $0.hasSuffix("e") }.map { String($0.dropLast()) + "ing" }
        return #"(?<!\p{script=Latin})(?:"# + (hints + withoutE).map { NSRegularExpression.escapedPattern(for: $0) }.joined(separator: "|")
            + #")(?:s|es|d|ed|ing|ged|ging|ted|ting)?(?!\p{script=Latin})"#
    }

    /// Every pattern is compiled once and run by NSRegularExpression over UTF-16 units, as Android matches.
    /// String.range(of:options: .regularExpression) picks its engine by how the string is stored, so the
    /// same text could take two routes. A pattern that does not compile on some iOS version matches
    /// nothing there, so that phone still answers, with the quick model. A unit test checks each one compiles.
    private static func compiled(_ pattern: String) -> NSRegularExpression? {
        try? NSRegularExpression(pattern: pattern)
    }

    private static let chartRegex = compiled(wholeWordPattern(chartVerbs))
    private static let reasoningRegex = compiled(wholeWordPattern(reasoningHints))

    /// An error name as typed: a letter before "Error", as in "TypeError" and "OSError", or "error" at the
    /// start of a longer name, as in "errorMessage" and "ErrorBoundary". The e in "Terror" is lower case.
    private static let errorNameRegex = compiled(#"[A-Za-z]Errors?(?![a-z])|(?<![A-Za-z])[Ee]rror(?=[A-Z])"#)

    /// An error name typed in one case, such as "keyerror" or "onerror": a whole word that ends in "error".
    /// "terror" ends in it too and is an everyday word, so it is left out. Matched on the lower-cased text.
    private static let oneCaseErrorNameRegex = compiled(
        #"(?<!\p{script=Latin})(?!terrors?(?!\p{script=Latin}))[a-z]+errors?(?!\p{script=Latin})"#
    )

    /// Two numbers with a sign between them. A number is a run of digits of any script, superscripts,
    /// subscripts or fractions, so "x² + 3" and "½ + ¼" count. CJK numerals are letters and do not.
    /// The classes are spelled out because \d and \s differ between this engine and Android's test JVM.
    private static let arithmeticRegex = compiled(
        #"[\p{Nd}\p{No}]+[\s\p{Z}\u0085]*[*+\-/^×÷][\s\p{Z}\u0085]*[\p{Nd}\p{No}]+"#
    )

    /// The characters stripped from both ends of a prompt, the same list as on Android. Swift's
    /// whitespacesAndNewlines and Kotlin's trim() disagree on U+0085, U+200B and U+001C to U+001F,
    /// and one such character could carry a prompt over a length limit on one phone only.
    private static let endCharacters: CharacterSet = {
        let ranges: [ClosedRange<Unicode.Scalar>] = [
            "\u{9}"..."\u{D}", "\u{1C}"..."\u{20}", "\u{85}"..."\u{85}", "\u{A0}"..."\u{A0}",
            "\u{1680}"..."\u{1680}", "\u{2000}"..."\u{200B}", "\u{2028}"..."\u{2029}",
            "\u{202F}"..."\u{202F}", "\u{205F}"..."\u{205F}", "\u{3000}"..."\u{3000}"
        ]
        return ranges.reduce(into: CharacterSet()) { $0.insert(charactersIn: $1) }
    }()

    /// False when a pattern did not compile on the iOS version the tests run on.
    static var everyPatternCompiled: Bool {
        [chartRegex, reasoningRegex, errorNameRegex, oneCaseErrorNameRegex, arithmeticRegex].allSatisfy { $0 != nil }
    }

    private static func matches(_ regex: NSRegularExpression?, _ text: String) -> Bool {
        guard let regex else { return false }
        return regex.firstMatch(in: text, range: NSRange(location: 0, length: text.utf16.count)) != nil
    }

    /// A plain substring test over UTF-16 units, as Kotlin's contains is. Swift's contains compares whole
    /// characters, so it misses "c++" or "email" when a joiner or a combining mark follows.
    private static func holds(_ text: String, _ part: String) -> Bool {
        text.range(of: part, options: .literal) != nil
    }

    public static func classify(_ prompt: String) -> PromptRouteDecision {
        let trimmed = prompt.trimmingCharacters(in: endCharacters)
        // One composed letter per accent, so "a" with a separate umlaut mark before a hint blocks it as "ä" does.
        let lower = trimmed.lowercased().precomposedStringWithCanonicalMapping
        // Android and the desktop count UTF-16 units, so the same prompt meets the same length limits here.
        let length = trimmed.utf16.count

        let hasProseOverride = proseOverrideHints.contains { holds(lower, $0) }
        let wantsChart = !hasProseOverride && matches(chartRegex, lower)

        if wantsChart {
            return PromptRouteDecision(role: .balanced, enableThinking: false, wantsChart: true, reason: "Structured chart")
        }

        let hasCodeFence = holds(trimmed, "```")
        // "TypeError" holds "error" inside a longer word, so error names have their own two patterns.
        let hasErrorName = matches(errorNameRegex, trimmed) || matches(oneCaseErrorNameRegex, lower)
        // "c++" ends in punctuation, so a word boundary cannot follow it.
        let hasReasoningCue = matches(reasoningRegex, lower) || holds(lower, "c++") || hasErrorName
        // A prompt over the length limit is deep whatever it holds, and the sum check is slow on a long run of digits.
        let hasArithmetic = length <= 420 && matches(arithmeticRegex, lower)

        if hasCodeFence || hasReasoningCue || hasArithmetic || length > 420 {
            return PromptRouteDecision(role: .smart, enableThinking: true, wantsChart: false, reason: "Deep reasoning")
        }

        if length < 85 && !holds(lower, "write ") && !holds(lower, "draft ") {
            return PromptRouteDecision(role: .fast, enableThinking: false, wantsChart: false, reason: "Quick answer")
        }

        return PromptRouteDecision(role: .balanced, enableThinking: false, wantsChart: false, reason: "Everyday writing")
    }

    public static func pickInstalledModel(
        for decision: PromptRouteDecision,
        installedIDs: [String]
    ) -> MobileModelDefinition? {
        // Catalog order, so the same installed set always gives the same model.
        let installed = MobileCatalog.all.filter { installedIDs.contains($0.id) }
        guard !installed.isEmpty else { return nil }

        if let exact = installed.first(where: { $0.role == decision.role }) {
            return exact
        }
        switch decision.role {
        case .smart:
            return installed.max(by: { $0.sizeBytes < $1.sizeBytes })
        case .fast:
            return installed.min(by: { $0.sizeBytes < $1.sizeBytes })
        case .balanced:
            let sorted = installed.sorted(by: { $0.sizeBytes < $1.sizeBytes })
            return sorted[sorted.count / 2]
        }
    }
}

public struct ParsedAssistantReply: Equatable, Sendable {
    public let reasoning: String
    public let content: String
    public let isThinking: Bool
}

public enum ThinkParser {
    public static func parse(_ raw: String) -> ParsedAssistantReply {
        let openTag = "<think>"
        let closeTag = "</think>"
        guard let openRange = raw.range(of: openTag) else {
            return ParsedAssistantReply(reasoning: "", content: raw, isThinking: false)
        }
        let afterOpen = raw[openRange.upperBound...]
        if let closeRange = afterOpen.range(of: closeTag) {
            let reasoning = String(afterOpen[..<closeRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            let before = String(raw[..<openRange.lowerBound])
            let after = String(afterOpen[closeRange.upperBound...])
            let content = (before + after).trimmingCharacters(in: .whitespacesAndNewlines)
            return ParsedAssistantReply(reasoning: reasoning, content: content, isThinking: false)
        } else {
            let reasoning = String(afterOpen).trimmingCharacters(in: .whitespacesAndNewlines)
            let before = String(raw[..<openRange.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            return ParsedAssistantReply(reasoning: reasoning, content: before, isThinking: true)
        }
    }
}

public func formatBytes(_ bytes: Int64) -> String {
    guard bytes > 0 else { return "0 B" }
    let value = Double(bytes)
    let locale = Locale(identifier: "en_US_POSIX")
    if value >= 1_073_741_824 { return String(format: "%.2f GB", locale: locale, value / 1_073_741_824) }
    if value >= 1_048_576 { return String(format: "%.1f MB", locale: locale, value / 1_048_576) }
    if value >= 1024 { return String(format: "%.0f KB", locale: locale, value / 1024) }
    return "\(bytes) B"
}
