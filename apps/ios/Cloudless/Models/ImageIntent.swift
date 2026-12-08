import Foundation

/// A plain request for a picture, and what to draw.
public struct ImageIntent: Equatable, Sendable {
    public let isImageRequest: Bool
    public let imagePrompt: String

    public static let none = ImageIntent(isImageRequest: false, imagePrompt: "")
}

/// The desktop picture-request rule (`detectImageIntent` in apps/server/src/runtime/imageRuntime.ts),
/// copied so the phone answers "draw a cat" with a picture and leaves charts, code and questions to
/// the chat model. `packages/shared/fixtures/image-intent-cases.json` holds the cases all three apps
/// must agree on.
public enum ImageIntentDetector {
    private static let maxIntentChars = 600

    private static let imageNouns = #"images?|pictures?|pics?|photos?|photographs?|illustrations?|drawings?|paintings?|sketch(?:es)?|artworks?|art|portraits?|logos?|wallpapers?|icons?|posters?|scenes?|renders?|renderings?|avatars?|banners?|stickers?|selfies?|headshots?|mascots?|album\s+covers?|cover\s+art|concept\s+art|pixel\s+art|digital\s+art|watercolou?rs?|cartoons?|comics?|profile\s+pic(?:ture)?s?|pfps?|(?:desktop|phone|lock\s?screen|zoom|iphone|android)\s+backgrounds?|thumbnails?"#
    private static let nounHeadFollower = #"(?=\s*$|\s*[,.!?;:]|\s+(?:of|for|showing|depicting|featuring|with|where|that|in|about|on|from|inspired|like|based|please|pls|thanks?|in\s+the\s+style)\b)"#
    private static let modifier = #"(?:(?!(?:with|for|of|and|or|to|that|in|on|from|about|using|which|who|so|but)\b)[\w'’-]+\s+)"#
    private static let questionLead = #"(?:is|are|was|were|does|did|has|have|had|could|should)(?:n['’]?t)?|can(?:['’]?t|not)?|don['’]?t|won['’]?t|would(?:n['’]?t(?!\s+(?:mind|hate)\b)|(?!\s+(?:love|like)\b))|will|what|why(?!\s+not\b)|how|when|where|explain|describe|summari[sz]e|tell|define|do(?=\s+(?:i|you|we|they|people)\b)"#
    private static let doQuestionLead = #"do(?!\s+(?:me\s+|us\s+)?(?:an?|another|some|one|two|three|four|\d+)\b)"#
    private static let strongVerbs = "draw|paint|sketch|illustrate|doodle"
    private static let weakVerbs = "generate|create|make|render|produce|design|craft|show|give|get|imagine|visualize|visualise|send"

    private static func ci(_ pattern: String) -> NSRegularExpression {
        // The patterns are fixed text checked by the shared cases, so a failure here is a programming error.
        try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
    }

    private static let genericNouns = ci(#"^(?:an?\s+|the\s+|some\s+)?(?:images?|pictures?|pics?)\s+(?:of|showing|depicting|featuring|with|where)\s+"#)
    private static let nonImageObject = ci(#"\b(?:charts?|graphs?|diagrams?|plots?|flow\s?charts?|histograms?|scatter\s?plots?|mind\s?maps?|timelines?|org(?:anization(?:al)?)?\s+charts?|wireframes?|schematics?|tables?|spreadsheets?|infographics?|venn|gantt|erds?|outlines?|uml|dashboards?)\b"#)
    private static let techSignal = ci(#"\b(?:svg|html|css|ascii|mermaid|plantuml|uml|tikz|latex|matplotlib|seaborn|plotly|d3(?:\.js)?|javascript|typescript|c\+\+|golang|sql|regex|json|yaml|xml|jsx|tsx|opengl|webgl|webgpu|three\s*\.?\s*js|threejs|3js|r3f|react[-\s]?three|babylon(?:\.?js)?|p5(?:\.?js)?|pixi(?:\.?js)?|phaser|a-frame|playcanvas|html5?\s+canvas|canvas\s+(?:api|element|game|animation|demo|app|scene|code|render(?:ing)?)|shader|glsl|wgsl|unity|unreal|godot|blender|interactive|playable|simulation)\b|\b(?:in|using|with)\s+(?:python|java|rust|swift|go|react|vue|kotlin|ruby|php|pillow|pil|opencv|node|3d)\b|\b3d\s+(?:scene|world|city|app|demo|viewer|game|model|environment|canvas)\b|\bpython\s+(?:code|script|program)\b|\bhow\s+(?:do|can|to|would|should)\b"#)
    private static let techFrame = ci(#"\b(?:code|script|snippet|component|function|program|programme|algorithm|api|prompt|alt[-\s]text|caption|description|filename)\b"#)
    private static let idioms: [NSRegularExpression] = [
        #"\bdraw(?:s|ing)?\s+(?:up|on|upon|from|out|in|near|back|down|together|to\s+a\s+close)\b"#,
        #"\bdraw(?:s|ing)?\s+(?:a\s+|the\s+|your\s+|my\s+|some\s+)?(?:conclusions?|comparisons?|parallels?|distinctions?|lines?\s+between|line\b|attention|inspiration|lots|straws|blood|blank|breath|criticism|fire|ire|cards?|crowds?|interest|support|closer|lessons?|salary|pension|water|bath)\b"#,
        #"\bpaint(?:s|ing)?\s+(?:a\s+)?(?:vivid\s+|clear\s+|bleak\s+|rosy\s+|grim\s+|full\s+|different\s+|complete\s+)?picture\s+of\s+(?:what|how|why|who|life|the\s+(?:situation|economy|state|future|past))\b"#,
        #"\bpaint(?:s|ing)?\s+(?:the\s+town|yourself|myself|themselves|them|him|her|us)\b"#,
        #"\bmake(?:s)?\s+a\s+scene\b(?!\s+(?:of|with|showing|depicting|where|featuring))"#,
        #"\bsketch(?:es|ing)?\s+(?:out\s+)?(?:a\s+|the\s+|an\s+)?(?:plan|outline|idea|proposal|strategy|architecture|approach|roadmap|design\s+doc|spec)\b"#,
        #"\billustrat(?:e|es|ing)\s+(?:how|why|what|the\s+(?:point|concept|idea|difference)|this\s+point|my\s+point|with\s+an?\s+example)\b"#,
        #"\b(?:the\s+)?(?:big|bigger|full|whole)\s+picture\b"#,
        #"\bget\s+the\s+picture\b|\bpicture\s+this\b|\bin\s+the\s+picture\b"#,
    ].map(ci)
    private static let leadingFiller = ci(#"^(?:(?:hey|hi|ok(?:ay)?|so|yo|cloudless)[,!.\s]+)*(?:(?:please|pls|kindly)\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need|would\s+like|'d\s+like|’d\s+like)\s+(?:you\s+to\s+)?|i'd\s+love\s+(?:you\s+to\s+|it\s+if\s+you\s+could\s+)?|let'?s\s+|go\s+ahead\s+and\s+|try\s+to\s+|help\s+me\s+)?(?:please\s+)?"#)
    private static let trailingFiller = ci(#"(?:[\s,]+(?:for\s+me|for\s+us|please|pls|thanks?|thank\s+you|thx|now|quickly|real\s+quick))+[\s.!?]*$|[\s.!?]+$"#)
    private static let mediumWords = ci(#"\b(?:watercolou?r|oil|acrylic|gouache|ink|pencil|charcoal|pastel|crayon|painting|drawing|sketch|illustration|line\s?art|pixel\s?art|vector|cartoon|anime|comic)\b"#)
    private static let sentenceSplit = ci(#"(?<=[.!?;])\s+"#)
    private static let frameSplit = ci(#"\s+(?:of|showing|depicting|featuring|where)\s+"#)
    private static let vagueObject = ci(#"^(?:it|this|that|something|anything)$"#)
    private static let endsWithQuestion = ci(#"\?[^\p{L}\p{N}]*$"#)
    private static let you = ci(#"\byou\b"#)
    private static let leadingPunctuation = ci(#"^[:\-–—,\s]+"#)
    private static let quotes = ci(#"^["'“”‘’]+|["'“”‘’]+$"#)
    private static let spaces = ci(#"\s+"#)
    private static let strong = ci(#"^(\#(strongVerbs))(?:s|ing)?\s+(?:me\s+|us\s+)?(.+)$"#)
    private static let weak = ci(#"^(?:\#(weakVerbs))(?:s|ing)?\s+(?:me\s+|us\s+)?(?:up\s+)?((?:(?:an?|the|some|one|two|three|four|\d+|another|few|couple\s+of)\s+)?\#(modifier){0,4}?(?:\#(imageNouns))\#(nounHeadFollower).*)$"#)
    private static func nounLed(_ lead: String) -> NSRegularExpression {
        ci(#"^(?:(?:i\s+(?:want|need|would\s+like|'d\s+like)|can\s+i\s+(?:get|have|see)|may\s+i\s+have)\s+)?((?:an?\s+|the\s+|some\s+)?(?:(?!(?:\#(lead))\b(?!-))\#(modifier)){0,3}?(?:\#(imageNouns))\s+(?:of|showing|depicting|featuring)\s+.+)$"#)
    }
    private static let nounLedPlain = nounLed(questionLead)
    private static let nounLedAsked = nounLed("\(questionLead)|\(doQuestionLead)")

    public static func detect(_ text: String?) -> ImageIntent {
        let input = replaceAll(spaces, in: text ?? "", with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !input.isEmpty, input.count <= maxIntentChars else { return .none }
        if test(techSignal, input) { return .none }
        if idioms.contains(where: { test($0, input) }) { return .none }

        let sentences = split(sentenceSplit, input)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        // The ask is the opening or closing line; a sentence buried in the middle is content.
        let candidates = sentences.count <= 2 ? sentences : [sentences[0], sentences[sentences.count - 1]]
        for sentence in candidates {
            if let found = detectInSentence(sentence) {
                return ImageIntent(isImageRequest: true, imagePrompt: found.imagePrompt.isEmpty ? cleanPrompt(input) : found.imagePrompt)
            }
        }
        return .none
    }

    // MARK: - Helpers

    private static func range(_ text: String) -> NSRange { NSRange(text.startIndex..., in: text) }

    private static func test(_ regex: NSRegularExpression, _ text: String) -> Bool {
        regex.firstMatch(in: text, range: range(text)) != nil
    }

    private static func groups(_ regex: NSRegularExpression, _ text: String) -> [String]? {
        guard let match = regex.firstMatch(in: text, range: range(text)) else { return nil }
        return (0..<match.numberOfRanges).map { index in
            Range(match.range(at: index), in: text).map { String(text[$0]) } ?? ""
        }
    }

    private static func replaceFirst(_ regex: NSRegularExpression, in text: String) -> String {
        guard let match = regex.firstMatch(in: text, range: range(text)),
              let found = Range(match.range, in: text) else { return text }
        return text.replacingCharacters(in: found, with: "")
    }

    private static func replaceAll(_ regex: NSRegularExpression, in text: String, with template: String) -> String {
        regex.stringByReplacingMatches(in: text, range: range(text), withTemplate: template)
    }

    private static func split(_ regex: NSRegularExpression, _ text: String) -> [String] {
        var parts: [String] = []
        var cursor = text.startIndex
        for match in regex.matches(in: text, range: range(text)) {
            guard let found = Range(match.range, in: text) else { continue }
            parts.append(String(text[cursor..<found.lowerBound]))
            cursor = found.upperBound
        }
        parts.append(String(text[cursor...]))
        return parts
    }

    private static func cleanPrompt(_ raw: String) -> String {
        var text = replaceFirst(leadingPunctuation, in: raw.trimmingCharacters(in: .whitespacesAndNewlines))
        for _ in 0..<3 {
            text = replaceFirst(trailingFiller, in: text).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        text = replaceFirst(genericNouns, in: text)
        text = replaceAll(quotes, in: text, with: "")
        return replaceAll(spaces, in: text, with: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func strongVerbPrompt(verb: String, object: String) -> String {
        if test(mediumWords, object) { return object }
        let lead = verb.lowercased()
        if lead.hasPrefix("paint") { return "painting of \(object)" }
        if lead.hasPrefix("sketch") { return "sketch of \(object)" }
        if lead.hasPrefix("illustrat") { return "illustration of \(object)" }
        if lead.hasPrefix("doodle") { return "doodle of \(object)" }
        return "drawing of \(object)"
    }

    private static func frameOf(_ phrase: String) -> String {
        split(frameSplit, phrase).first ?? phrase
    }

    private static func rejectsFrame(_ phrase: String) -> Bool {
        let frame = frameOf(phrase)
        return test(nonImageObject, frame) || test(techFrame, frame)
    }

    private static func detectInSentence(_ sentence: String) -> ImageIntent? {
        let body = replaceFirst(leadingFiller, in: sentence).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return nil }

        if let match = groups(strong, body) {
            let object = cleanPrompt(match[2])
            guard !object.isEmpty else { return nil }
            if test(vagueObject, object) { return ImageIntent(isImageRequest: true, imagePrompt: "") }
            let lead = split(spaces, object).prefix(5).joined(separator: " ")
            if test(nonImageObject, lead) || test(techFrame, frameOf(lead)) { return nil }
            return ImageIntent(isImageRequest: true, imagePrompt: strongVerbPrompt(verb: match[1], object: object))
        }

        if let match = groups(weak, body) {
            if rejectsFrame(match[1]) { return nil }
            return ImageIntent(isImageRequest: true, imagePrompt: cleanPrompt(match[1]))
        }

        // "Can you do pixel art of a dragon?" ends with a question mark and is still a request.
        let leading = groups(leadingFiller, sentence)?.first ?? ""
        let asked = test(endsWithQuestion, sentence) && !test(you, leading)
        if let match = groups(asked ? nounLedAsked : nounLedPlain, body) {
            if rejectsFrame(match[1]) { return nil }
            return ImageIntent(isImageRequest: true, imagePrompt: cleanPrompt(match[1]))
        }
        return nil
    }
}
