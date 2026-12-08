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
    /// The query sent to the web for this reply, when one was.
    public var webQuery: String?
    /// The web results the reply was given. Empty when a search found nothing or failed.
    public var sources: [WebSource]?
    /// The file name of a picture this reply made, in the store's Pictures folder.
    public var pictureFile: String?
    public let createdAt: Date

    public init(
        id: UUID = UUID(),
        role: MessageRole,
        content: String,
        reasoning: String = "",
        thinkingSeconds: Double? = nil,
        modelLabel: String? = nil,
        tokensPerSecond: Double? = nil,
        webQuery: String? = nil,
        sources: [WebSource]? = nil,
        pictureFile: String? = nil,
        createdAt: Date = Date()
    ) {
        self.id = id
        self.role = role
        self.content = content
        self.reasoning = reasoning
        self.thinkingSeconds = thinkingSeconds
        self.modelLabel = modelLabel
        self.tokensPerSecond = tokensPerSecond
        self.webQuery = webQuery
        self.sources = sources
        self.pictureFile = pictureFile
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
        var text = String(values[index])
        // Swift prints exponent form from 1e16 up and below 1e-4. Show a plain decimal instead.
        if text.contains("e"), let plain = Decimal(string: text, locale: Locale(identifier: "en_US_POSIX")), !plain.isNaN {
            text = plain.description
        }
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

/// Text that a model may write as a JSON string or as a bare number, such as a year label.
private struct LenientText: Decodable {
    let value: String

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if let text = try? container.decode(String.self) {
            value = text
        } else if let whole = try? container.decode(Int.self) {
            value = String(whole)
        } else {
            let text = String(try container.decode(Double.self))
            value = text.hasSuffix(".0") ? String(text.dropLast(2)) : text
        }
    }
}

// Decoding lives in extensions so the memberwise initializers stay. It is lenient where
// Android and desktop are: numbers are read as text, and a missing type or series name gets a default.
extension CloudlessChartSeries {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        name = try container.decodeIfPresent(LenientText.self, forKey: .name)?.value ?? ""
        values = try container.decode([Double].self, forKey: .values)
    }
}

extension CloudlessChartMetric {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        label = try container.decode(String.self, forKey: .label)
        value = try container.decode(LenientText.self, forKey: .value).value
        delta = try container.decodeIfPresent(LenientText.self, forKey: .delta)?.value
    }
}

extension CloudlessChartSpec {
    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        let declaredType = try container.decodeIfPresent(String.self, forKey: .type)
        title = try container.decode(String.self, forKey: .title)
        subtitle = try container.decodeIfPresent(String.self, forKey: .subtitle)
        unit = try container.decodeIfPresent(String.self, forKey: .unit)
        labels = try container.decodeIfPresent([LenientText].self, forKey: .labels)?.map(\.value)
        series = try container.decodeIfPresent([CloudlessChartSeries].self, forKey: .series)?
            .enumerated()
            .map { index, item in
                item.name.isEmpty ? CloudlessChartSeries(name: "Series \(index + 1)", values: item.values) : item
            }
        metrics = try container.decodeIfPresent([CloudlessChartMetric].self, forKey: .metrics)
        takeaway = try container.decodeIfPresent(String.self, forKey: .takeaway)
        // With no type, the content says what to draw. Nothing to draw is not a chart,
        // so the block stays as JSON the person can read.
        if let declaredType {
            type = declaredType
        } else if series?.contains(where: { !$0.values.isEmpty }) == true {
            type = "line"
        } else if metrics?.isEmpty == false {
            type = "kpi"
        } else {
            throw DecodingError.keyNotFound(
                CodingKeys.type,
                .init(codingPath: container.codingPath, debugDescription: "No type, series or metrics")
            )
        }
    }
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
        // Read valid JSON as written. The repair turns curly quotes inside a title into
        // bare quotes, so it runs only when the text does not decode as it is.
        decodeSpec(raw) ?? decodeSpec(repairJSON(raw))
    }

    private static func decodeSpec(_ text: String) -> CloudlessChartSpec? {
        guard let data = text.data(using: .utf8) else { return nil }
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
