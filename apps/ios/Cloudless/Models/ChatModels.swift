import Foundation

public enum AppearancePreference: String, Codable, CaseIterable, Sendable {
    case system
    case light
    case dark

    public var label: String {
        switch self {
        case .system: return "System"
        case .light: return "Daylight"
        case .dark: return "Twilight"
        }
    }
}

public enum MessageRole: String, Codable, Sendable {
    case user
    case assistant
}

public struct ChatMessage: Identifiable, Codable, Equatable, Sendable {
    public let id: UUID
    public let role: MessageRole
    public var content: String
    public var reasoning: String
    public var thinkingSeconds: Double?
    public var modelLabel: String?
    public var tokensPerSecond: Double?
    public let createdAt: Date

    public init(
        id: UUID = UUID(),
        role: MessageRole,
        content: String,
        reasoning: String = "",
        thinkingSeconds: Double? = nil,
        modelLabel: String? = nil,
        tokensPerSecond: Double? = nil,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.role = role
        self.content = content
        self.reasoning = reasoning
        self.thinkingSeconds = thinkingSeconds
        self.modelLabel = modelLabel
        self.tokensPerSecond = tokensPerSecond
        self.createdAt = createdAt
    }
}

public struct Conversation: Identifiable, Codable, Equatable, Sendable {
    public let id: UUID
    public var title: String
    public var messages: [ChatMessage]
    public let createdAt: Date
    public var updatedAt: Date

    public init(
        id: UUID = UUID(),
        title: String = "New chat",
        messages: [ChatMessage] = [],
        createdAt: Date = Date(),
        updatedAt: Date = Date()
    ) {
        self.id = id
        self.title = title
        self.messages = messages
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

// MARK: - Cloudless Chart Block Parser

public struct CloudlessChartSeries: Codable, Equatable, Sendable {
    public let name: String
    public let values: [Double]

    func tableValue(at index: Int) -> String {
        guard values.indices.contains(index), values[index].isFinite else { return "–" }
        let text = String(values[index])
        return text.hasSuffix(".0") ? String(text.dropLast(2)) : text
    }
}

public struct CloudlessChartMetric: Codable, Equatable, Sendable {
    public let label: String
    public let value: String
    public let delta: String?
}

public struct CloudlessChartSpec: Codable, Equatable, Sendable {
    public let type: String
    public let title: String
    public let subtitle: String?
    public let unit: String?
    public let labels: [String]?
    public let series: [CloudlessChartSeries]?
    public let metrics: [CloudlessChartMetric]?
    public let takeaway: String?
}

public enum MessageSegment: Equatable, Sendable {
    case markdown(String)
    case chart(CloudlessChartSpec)
    case chartBuilding
}

public enum CloudlessChartParser {
    public static func splitSegments(_ text: String, isStreaming: Bool = false) -> [MessageSegment] {
        let fence = "```cloudless-chart"
        guard text.contains(fence) else {
            return text.isEmpty ? [] : [.markdown(text)]
        }

        var segments: [MessageSegment] = []
        var cursor = text.startIndex

        while let start = text.range(of: fence, range: cursor..<text.endIndex) {
            let prefix = String(text[cursor..<start.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !prefix.isEmpty {
                segments.append(.markdown(prefix))
            }

            let bodyStart = start.upperBound
            if let end = text.range(of: "```", range: bodyStart..<text.endIndex) {
                let rawJson = String(text[bodyStart..<end.lowerBound]).trimmingCharacters(in: .whitespacesAndNewlines)
                if let spec = parseSpec(rawJson) {
                    segments.append(.chart(spec))
                } else {
                    segments.append(.markdown("```json\n\(rawJson)\n```"))
                }
                cursor = end.upperBound
            } else {
                segments.append(isStreaming ? .chartBuilding : .markdown(String(text[start.lowerBound...])))
                cursor = text.endIndex
                break
            }
        }

        if cursor < text.endIndex {
            let suffix = String(text[cursor..<text.endIndex]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !suffix.isEmpty {
                segments.append(.markdown(suffix))
            }
        }

        return segments
    }

    public static func parseSpec(_ raw: String) -> CloudlessChartSpec? {
        let cleaned = repairJSON(raw)
        guard let data = cleaned.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(CloudlessChartSpec.self, from: data)
    }

    /// Repairs common LLM JSON hiccups (curly quotes, trailing commas).
    static func repairJSON(_ raw: String) -> String {
        var s = raw
            .replacingOccurrences(of: "\u{201C}", with: "\"")
            .replacingOccurrences(of: "\u{201D}", with: "\"")
            .replacingOccurrences(of: "\u{2018}", with: "'")
            .replacingOccurrences(of: "\u{2019}", with: "'")
        // Remove trailing commas before } or ]
        s = s.replacingOccurrences(of: #",\s*([}\]])"#, with: "$1", options: .regularExpression)
        return s.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
