import Foundation

/// One web result kept with a reply, so the person can see and open where an answer came from.
public struct WebSource: Codable, Equatable, Hashable, Sendable {
    public let title: String
    public let url: String
    public let snippet: String

    public init(title: String, url: String, snippet: String) {
        self.title = title
        self.url = url
        self.snippet = snippet
    }

    public var domain: String {
        guard let host = URL(string: url)?.host else { return url }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}

/// Decides when a phone chat needs current facts from the web, and what short query to send.
/// It is separate from PromptRouter, so the choice of model stays the same on both phones.
public enum WebSearchIntent {
    /// Words that ask for a search outright.
    private static let explicitPattern =
        #"\b(?:search\s+(?:the\s+)?(?:web|internet|online)|search\s+it|web\s+search|online\s+search|look\s+(?:it|this|that|them)\s+up|look\s+online|check\s+online|find\s+online|browse\s+(?:the\s+)?(?:web|internet))\b|^(?:please\s+)?(?:search\s+for|look\s+up|google)\b"#

    /// Words that ask to keep this question off the web. They win over every other rule.
    private static let refusalPattern =
        #"\b(?:don['’]?t|do\s+not|never|no\s+need\s+to|without)\s+(?:\w+\s+){0,2}?(?:search|google|look\s+(?:\w+\s+)?up|brows|go\s+online|use\s+the\s+(?:web|internet))|\b(?:stay\s+offline|keep\s+(?:it|this)\s+offline|offline\s+only|no\s+(?:web|internet|online)\s+search(?:es|ing)?)\b"#

    /// Words that need facts newer than a model's training.
    private static let timePattern =
        #"\b(?:today|today's|tonight|tomorrow|yesterday|this\s+(?:week|weekend|month|year|morning|afternoon|evening)|next\s+(?:week|weekend|month)|last\s+night|right\s+now|currently|latest|newest|news|headlines?|happening|weather|forecast|scores?|standings|stock\s+price|share\s+price|exchange\s+rate|election|upcoming|events?\s+(?:in|near)|open\s+now|recent(?:ly)?|20[2-9][0-9])\b"#

    /// Writing and code tasks work on text the person gave, so a time word there is not a request for news.
    private static let taskPattern =
        #"^(?:(?:hey\s+)?(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:write|draft|rewrite|translate|summari[sz]e|proofread|edit|fix|refactor|explain\s+this|convert|format|remind(?:\s+me)?|(?:set|add|create|schedule)\s+(?:(?:me|us)\s+)?(?:a\s+)?reminder|remember\s+(?:to|that))\b"#

    /// Words left over after the ask in "search the web for the answer" that name no topic.
    private static let fillerWords: Set<String> = [
        "search", "searching", "google", "look", "it", "up", "this", "that", "them", "the", "web", "internet",
        "online", "for", "a", "an", "answer", "answers", "please", "can", "could", "would", "you", "do",
        "and", "tell", "me", "again", "instead", "now", "use", "using", "on", "try", "just", "browse", "find",
        "check", "info", "information", "about", "results", "result", "of", "to", "out", "web-search", "pls"
    ]

    private static let refusalRegex = try? NSRegularExpression(pattern: refusalPattern, options: [.caseInsensitive])
    private static let explicitRegex = try? NSRegularExpression(pattern: explicitPattern, options: [.caseInsensitive])
    private static let timeRegex = try? NSRegularExpression(pattern: timePattern, options: [.caseInsensitive])
    private static let taskRegex = try? NSRegularExpression(pattern: taskPattern, options: [.caseInsensitive])

    /// The longest query sent. A search engine gets a short question, never pasted text.
    static let maxQueryLength = 120

    static var everyPatternCompiled: Bool {
        [refusalRegex, explicitRegex, timeRegex, taskRegex].allSatisfy { $0 != nil }
    }

    private static func matches(_ regex: NSRegularExpression?, _ text: String) -> Bool {
        guard let regex else { return false }
        return regex.firstMatch(in: text, range: NSRange(location: 0, length: text.utf16.count)) != nil
    }

    /// The query to search for this prompt, or nil when the prompt does not need the web.
    /// `previousUserPrompt` is the question before this one, used when the prompt only says "search the web".
    public static func query(for prompt: String, previousUserPrompt: String?) -> String? {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !trimmed.contains("```"), !matches(refusalRegex, trimmed) else { return nil }
        // Long text is pasted material, and a writing task is about the text it was given. Neither is
        // searched, even when the text itself says "search the web".
        guard trimmed.utf16.count <= 300, !matches(taskRegex, trimmed) else { return nil }

        let explicit = matches(explicitRegex, trimmed)
        if explicit {
            if namesNoTopic(trimmed) {
                if let previous = previousUserPrompt?.trimmingCharacters(in: .whitespacesAndNewlines),
                   !previous.isEmpty, previous.utf16.count <= 300, !previous.contains("```"),
                   !matches(taskRegex, previous), !matches(refusalRegex, previous) {
                    return shortQuery(from: previous)
                }
                return nil
            }
            return shortQuery(from: trimmed)
        }

        return matches(timeRegex, trimmed) ? shortQuery(from: trimmed) : nil
    }

    /// The last earlier prompt that names a topic, so "search again" after "search the web for the answer"
    /// still searches for the question before both.
    public static func lastTopic(in userPrompts: [String]) -> String? {
        userPrompts.last { !namesNoTopic($0) }
    }

    /// True when every word is part of the ask, as in "Search the web for the answer".
    static func namesNoTopic(_ prompt: String) -> Bool {
        let words = prompt.lowercased()
            .components(separatedBy: CharacterSet.alphanumerics.inverted)
            .filter { !$0.isEmpty }
        return words.allSatisfy { fillerWords.contains($0) }
    }

    /// The prompt without the ask, on one line, cut at a word to the query limit.
    static func shortQuery(from text: String) -> String {
        var query = text.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        let leadIns = [
            #"^(?:hey\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?"#,
            #"^please\s+"#,
            #"^(?:search|google|look\s+up|browse|check)\s+(?:the\s+)?(?:(?:web|internet|online)\b\s*)?(?:(?:for|about)\b\s*)?"#,
            #"^(?:find|look)\s+online\s+(?:for\s+)?"#,
            #"[,.;!?]?\s*\b(?:(?:please\s+)?(?:search|check|look)\s+(?:the\s+)?(?:web|internet|online)|web\s+search)\b(?:\s+for\s+(?:it|this|that|the\s+answer))?"#,
        ]
        for lead in leadIns {
            query = query.replacingOccurrences(of: lead, with: "", options: [.regularExpression, .caseInsensitive])
        }
        query = query.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "?!.,")))
        if query.isEmpty { query = text.trimmingCharacters(in: .whitespacesAndNewlines) }
        guard query.count > maxQueryLength else { return query }
        let cut = String(query.prefix(maxQueryLength))
        if let space = cut.lastIndex(of: " ") {
            return String(cut[..<space])
        }
        return cut
    }
}

/// Reads DuckDuckGo's HTML and Lite result pages. Ported from the desktop parsers in agentTools.ts.
public enum DuckDuckGoParser {
    public static func parseHTML(_ html: String, maxResults: Int = 6) -> [WebSource] {
        let cleaned = replace(
            #"<div\b[^>]*class="[^"]*\bresult--ad\b[^"]*"[^>]*>[\s\S]*?(?=<div\b[^>]*class="[^"]*\bresult\b|$)"#,
            in: html,
            with: ""
        )
        let links = allMatches(#"<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>"#, in: cleaned)
            .compactMap { match -> (url: String, title: String, index: Int)? in
                let href = unwrap(match.groups[0], base: "https://html.duckduckgo.com")
                guard isWebURL(href), !isDuckDuckGo(href) else { return nil }
                let title = plainText(match.groups[1])
                return title.isEmpty ? nil : (href, title, match.location)
            }
        let snippets = allMatches(#"<(?:a|div)\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)</(?:a|div)>"#, in: cleaned)
            .map { (text: plainText($0.groups[0]), index: $0.location) }
        return pair(links: links, snippets: snippets, maxResults: maxResults)
    }

    public static func parseLite(_ html: String, maxResults: Int = 6) -> [WebSource] {
        let links = allMatches(#"<a\b([^>]*)>([\s\S]*?)</a>"#, in: html)
            .compactMap { match -> (url: String, title: String, index: Int)? in
                let attrs = match.groups[0]
                guard firstMatch(#"\bclass\s*=\s*(?:"[^"]*\bresult-link\b[^"]*"|'[^']*\bresult-link\b[^']*')"#, in: attrs) != nil,
                      let hrefMatch = firstMatch(#"\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')"#, in: attrs) else { return nil }
                let rawHref = hrefMatch.groups[0].isEmpty ? hrefMatch.groups[1] : hrefMatch.groups[0]
                let href = unwrap(rawHref, base: "https://lite.duckduckgo.com")
                guard isWebURL(href), !isDuckDuckGo(href) else { return nil }
                let title = plainText(match.groups[1])
                return title.isEmpty ? nil : (href, title, match.location)
            }
        let snippets = allMatches(#"<td\b[^>]*class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)</td>"#, in: html)
            .map { (text: plainText($0.groups[0]), index: $0.location) }
        return pair(links: links, snippets: snippets, maxResults: maxResults)
    }

    /// True for a page DuckDuckGo shows instead of results when it suspects a bot.
    public static func isBotChallenge(status: Int, html: String) -> Bool {
        if status == 202 || status == 403 || status == 429 { return true }
        return firstMatch(#"anomaly-modal|challenge-form|bots use duckduckgo"#, in: html, options: [.caseInsensitive]) != nil
    }

    private static func pair(
        links: [(url: String, title: String, index: Int)],
        snippets: [(text: String, index: Int)],
        maxResults: Int
    ) -> [WebSource] {
        let cap = min(max(1, maxResults), 10)
        var results: [WebSource] = []
        for (i, link) in links.enumerated() where results.count < cap {
            let next = i + 1 < links.count ? links[i + 1].index : Int.max
            let snippet = snippets.first { $0.index > link.index && $0.index < next }?.text ?? ""
            results.append(WebSource(title: link.title, url: link.url, snippet: snippet))
        }
        return results
    }

    private static func unwrap(_ rawHref: String, base: String) -> String {
        var href = decodeEntities(rawHref)
        if href.hasPrefix("//") { href = "https:" + href }
        if let components = URLComponents(string: URL(string: href, relativeTo: URL(string: base))?.absoluteString ?? href),
           let target = components.queryItems?.first(where: { $0.name == "uddg" })?.value,
           !target.isEmpty {
            return target
        }
        return href
    }

    private static func isWebURL(_ text: String) -> Bool {
        let lower = text.lowercased()
        return lower.hasPrefix("http://") || lower.hasPrefix("https://")
    }

    private static func isDuckDuckGo(_ text: String) -> Bool {
        guard let host = URL(string: text)?.host?.lowercased() else { return true }
        return host == "duckduckgo.com" || host.hasSuffix(".duckduckgo.com")
    }

    static func plainText(_ html: String) -> String {
        let noTags = replace(#"<[^>]+>"#, in: html, with: "")
        return decodeEntities(noTags)
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func decodeEntities(_ input: String) -> String {
        var text = input
            .replacingOccurrences(of: "&nbsp;", with: " ", options: .caseInsensitive)
            .replacingOccurrences(of: "&lt;", with: "<", options: .caseInsensitive)
            .replacingOccurrences(of: "&gt;", with: ">", options: .caseInsensitive)
            .replacingOccurrences(of: "&quot;", with: "\"", options: .caseInsensitive)
            .replacingOccurrences(of: "&#39;", with: "'")
            .replacingOccurrences(of: "&middot;", with: "·", options: .caseInsensitive)
            .replacingOccurrences(of: "&mdash;", with: "—", options: .caseInsensitive)
            .replacingOccurrences(of: "&ndash;", with: "–", options: .caseInsensitive)
            .replacingOccurrences(of: "&rsquo;", with: "\u{2019}", options: .caseInsensitive)
            .replacingOccurrences(of: "&lsquo;", with: "\u{2018}", options: .caseInsensitive)
            .replacingOccurrences(of: "&ldquo;", with: "\u{201C}", options: .caseInsensitive)
            .replacingOccurrences(of: "&rdquo;", with: "\u{201D}", options: .caseInsensitive)
            .replacingOccurrences(of: "&hellip;", with: "…", options: .caseInsensitive)
            .replacingOccurrences(of: "&apos;", with: "'", options: .caseInsensitive)
        for match in allMatches(#"&#(x[0-9a-fA-F]+|[0-9]+);"#, in: text).reversed() {
            let code = match.groups[0]
            let value = code.hasPrefix("x") || code.hasPrefix("X")
                ? UInt32(code.dropFirst(), radix: 16)
                : UInt32(code, radix: 10)
            let replacement = value.flatMap(Unicode.Scalar.init).map { String(Character($0)) } ?? ""
            if let range = Range(NSRange(location: match.location, length: match.length), in: text) {
                text.replaceSubrange(range, with: replacement)
            }
        }
        // Last, so "&amp;lt;" stays the text "&lt;".
        return text.replacingOccurrences(of: "&amp;", with: "&", options: .caseInsensitive)
    }

    private struct Match {
        let location: Int
        let length: Int
        let groups: [String]
    }

    private static var regexCache: [String: NSRegularExpression] = [:]
    private static let cacheLock = NSLock()

    private static func regex(_ pattern: String, options: NSRegularExpression.Options = []) -> NSRegularExpression? {
        let key = "\(options.rawValue)|\(pattern)"
        cacheLock.lock()
        defer { cacheLock.unlock() }
        if let cached = regexCache[key] { return cached }
        let compiled = try? NSRegularExpression(pattern: pattern, options: options)
        regexCache[key] = compiled
        return compiled
    }

    private static func allMatches(_ pattern: String, in text: String, options: NSRegularExpression.Options = [.caseInsensitive]) -> [Match] {
        guard let regex = regex(pattern, options: options) else { return [] }
        let ns = text as NSString
        return regex.matches(in: text, range: NSRange(location: 0, length: ns.length)).map { result in
            let groups = (1..<max(1, result.numberOfRanges)).map { i -> String in
                let range = result.range(at: i)
                return range.location == NSNotFound ? "" : ns.substring(with: range)
            }
            return Match(location: result.range.location, length: result.range.length, groups: groups)
        }
    }

    private static func firstMatch(_ pattern: String, in text: String, options: NSRegularExpression.Options = [.caseInsensitive]) -> Match? {
        allMatches(pattern, in: text, options: options).first
    }

    private static func replace(_ pattern: String, in text: String, with replacement: String) -> String {
        guard let regex = regex(pattern, options: [.caseInsensitive]) else { return text }
        return regex.stringByReplacingMatches(in: text, range: NSRange(location: 0, length: (text as NSString).length), withTemplate: replacement)
    }
}

public enum WebSearchError: LocalizedError {
    case rateLimited
    case httpStatus(Int)

    public var errorDescription: String? {
        switch self {
        case .rateLimited: return "The search service is busy. Try again in a moment."
        case .httpStatus(let code): return "Web search failed with HTTP \(code)."
        }
    }
}

/// Sends a query to DuckDuckGo, the same service the desktop app uses, and reads the results.
/// No cookies or cache are kept, and nothing but the query leaves the phone.
public final class WebSearchClient: Sendable {
    private let session: URLSession

    public init() {
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 8
        config.timeoutIntervalForResource = 12
        config.httpCookieStorage = nil
        config.urlCache = nil
        session = URLSession(configuration: config)
    }

    private static let maxHTMLBytes = 2 * 1024 * 1024

    public func search(_ query: String, maxResults: Int = 5) async throws -> [WebSource] {
        var components = URLComponents(string: "https://html.duckduckgo.com/html/")!
        components.queryItems = [URLQueryItem(name: "q", value: query)]
        let primary = try await fetch(components.url!, parser: DuckDuckGoParser.parseHTML, maxResults: maxResults)
        if !primary.results.isEmpty || !primary.challenged {
            return primary.results
        }
        // The HTML page refused us. The Lite page often still answers.
        var lite = URLComponents(string: "https://lite.duckduckgo.com/lite/")!
        lite.queryItems = [URLQueryItem(name: "q", value: query)]
        let fallback = try? await fetch(lite.url!, parser: DuckDuckGoParser.parseLite, maxResults: maxResults)
        if let fallback, !fallback.results.isEmpty {
            return fallback.results
        }
        try Task.checkCancellation()
        throw WebSearchError.rateLimited
    }

    /// Reads the text of the first `maxPages` results that are ordinary pages, side by side.
    /// A page that is slow, large or not HTML is skipped, so the answer never waits long on one site.
    /// Returns the readable lines of each page, by URL.
    public func readPages(_ sources: [WebSource], maxPages: Int = 2) async -> [String: [String]] {
        // One page per site: two listings from the same site mostly repeat each other.
        var domains = Set<String>()
        let picked = Array(sources.filter { PageReader.isReadable($0.url) && domains.insert($0.domain).inserted }.prefix(maxPages))
        return await withTaskGroup(of: (String, [String])?.self) { group in
            for source in picked {
                group.addTask { [session] in
                    guard let url = URL(string: source.url) else { return nil }
                    var request = URLRequest(url: url, timeoutInterval: 6)
                    request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
                    request.setValue("text/html,application/xhtml+xml;q=0.9", forHTTPHeaderField: "Accept")
                    request.setValue("en-US,en;q=0.9", forHTTPHeaderField: "Accept-Language")
                    guard let (bytes, response) = try? await session.bytes(for: request) else { return nil }
                    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                          (http.value(forHTTPHeaderField: "Content-Type") ?? "text/html").lowercased().contains("html") else {
                        bytes.task.cancel()
                        return nil
                    }
                    guard let data = try? await Self.read(bytes, limit: Self.maxPageBytes) else { return nil }
                    let html = String(decoding: data, as: UTF8.self)
                    let lines = PageReader.readableLines(html)
                    return lines.isEmpty ? nil : (source.url, lines)
                }
            }
            var pages: [String: [String]] = [:]
            for await item in group {
                if let (url, lines) = item { pages[url] = lines }
            }
            return pages
        }
    }

    /// Reads at most `limit` bytes and then stops the download, so a huge page never sits in memory whole.
    static func read<S: AsyncSequence>(_ bytes: S, limit: Int, onLimit: () -> Void = {}) async throws -> Data where S.Element == UInt8 {
        var data = Data()
        data.reserveCapacity(min(limit, 64 * 1024))
        for try await byte in bytes {
            data.append(byte)
            if data.count >= limit {
                onLimit()
                break
            }
        }
        return data
    }

    private static func read(_ bytes: URLSession.AsyncBytes, limit: Int) async throws -> Data {
        try await read(bytes, limit: limit, onLimit: { bytes.task.cancel() })
    }

    private static let maxPageBytes = 1024 * 1024
    private static let userAgent = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"

    private func fetch(
        _ url: URL,
        parser: (String, Int) -> [WebSource],
        maxResults: Int
    ) async throws -> (results: [WebSource], challenged: Bool) {
        var request = URLRequest(url: url)
        request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("text/html,application/xhtml+xml;q=0.9,*/*;q=0.8", forHTTPHeaderField: "Accept")
        request.setValue("en-US,en;q=0.9", forHTTPHeaderField: "Accept-Language")
        let (bytes, response) = try await session.bytes(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let html = String(decoding: try await Self.read(bytes, limit: Self.maxHTMLBytes), as: UTF8.self)
        let results = parser(html, maxResults)
        if status == 202 || status == 403 || status == 429 {
            return (results, results.isEmpty)
        }
        guard (200..<300).contains(status) else { throw WebSearchError.httpStatus(status) }
        return (results, results.isEmpty && DuckDuckGoParser.isBotChallenge(status: status, html: html))
    }
}

/// Turns a result page into short lines of readable text, the way the desktop reader drops page furniture.
public enum PageReader {
    private static let skippedHosts = [
        "youtube.com", "youtu.be", "reddit.com", "x.com", "twitter.com", "facebook.com",
        "instagram.com", "tiktok.com", "pinterest.com", "linkedin.com",
    ]

    /// True for an http(s) page on a site that serves readable HTML, not a file or a social feed.
    public static func isReadable(_ rawURL: String) -> Bool {
        guard let url = URL(string: rawURL), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased() else { return false }
        let bare = host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
        if skippedHosts.contains(where: { bare == $0 || bare.hasSuffix("." + $0) }) { return false }
        let fileExtensions: Set<String> = ["pdf", "zip", "gz", "dmg", "exe", "png", "jpg", "jpeg", "gif", "webp", "svg", "mp4", "mov", "mp3", "wav"]
        return !fileExtensions.contains(url.pathExtension.lowercased())
    }

    /// Lines that read as text: scripts, styles, menus and footers removed, each line said once,
    /// and share, save, cookie and sign-in prompts left out.
    public static func readableLines(_ html: String, maxLines: Int = 80) -> [String] {
        // A page that marks its main content is read from there, past the menus and filters.
        var text = html.range(of: #"(?is)<main\b.*?</main\s*>"#, options: .regularExpression).map { String(html[$0]) } ?? html
        for (pattern, replacement) in [
            (#"(?is)<(script|style|noscript|svg|nav|footer|header|form|iframe|template|button|select|label)\b.*?</\1\s*>"#, " "),
            (#"(?is)<!--.*?-->"#, " "),
            (#"(?i)<(br|/p|/div|/li|/h[1-6]|/tr|/td|/section|/article|/a)\b[^>]*>"#, "\n"),
            (#"<[^>]+>"#, " "),
        ] {
            text = text.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
        }
        text = DuckDuckGoParser.decodeEntities(text)
        let noise = #"(?i)^(?:save this|share this|sign in|log in|sign up|subscribe|accept|cookie|we use cookies|your version of internet explorer|skip to|menu|search|follow us|privacy policy|terms of)"#
        var seen = Set<String>()
        var lines: [String] = []
        for raw in text.components(separatedBy: "\n") {
            let line = raw.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            // Fewer than three words is a label or a button, not something to read.
            guard line.count >= 12, line.count <= 400, line.split(separator: " ").count >= 3,
                  line.range(of: noise, options: .regularExpression) == nil,
                  seen.insert(line.lowercased()).inserted else { continue }
            lines.append(line)
            if lines.count >= maxLines { break }
        }
        return lines
    }
}

/// Builds the text that puts search results in front of the model.
public enum WebSearchPrompt {
    public static func todayLine(_ now: Date = Date(), locale: Locale = Locale(identifier: "en_US_POSIX")) -> String {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.dateFormat = "EEEE, MMMM d, yyyy"
        return "Today is \(formatter.string(from: now))."
    }

    /// The results block, cut to `byteBudget` UTF-8 bytes. Titles and snippets come first, dropping whole
    /// results from the end and then shortening the last snippet if even they do not fit. Whatever room is
    /// left is shared between the pages that were read, as whole lines in page order.
    public static func resultsBlock(query: String, sources: [WebSource], pages: [String: [String]] = [:], byteBudget: Int) -> String {
        let header = "Web search results for \"\(query)\":"
        var entries = sources.enumerated().map { index, source in
            var line = "[\(index + 1)] \(source.title) (\(source.domain))"
            if !source.snippet.isEmpty { line += "\n\(source.snippet)" }
            return line
        }
        func render(_ items: [String]) -> String {
            ([header] + items).joined(separator: "\n\n")
        }
        while entries.count > 1 && render(entries).utf8.count > byteBudget {
            entries.removeLast()
        }
        if render(entries).utf8.count > byteBudget, var last = entries.popLast() {
            while !last.isEmpty && render(entries + [last + "…"]).utf8.count > byteBudget {
                last.removeLast()
            }
            return render(entries + [last + "…"])
        }

        let readIndexes = entries.indices.filter { !(pages[sources[$0].url] ?? []).isEmpty }
        guard !readIndexes.isEmpty else { return render(entries) }
        let lead = "\nFrom the page:"
        let room = byteBudget - render(entries).utf8.count
        let share = room / readIndexes.count - lead.utf8.count
        guard share >= 80 else { return render(entries) }
        for index in readIndexes {
            var used = 0
            var kept: [String] = []
            for line in pages[sources[index].url] ?? [] {
                let cost = line.utf8.count + 1
                if used + cost > share { break }
                kept.append(line)
                used += cost
            }
            if !kept.isEmpty {
                entries[index] += lead + "\n" + kept.joined(separator: "\n")
            }
        }
        return render(entries)
    }

    /// Room for results in the prompt, in UTF-8 bytes: two bytes for each token of context left
    /// after the reply's 1024. clipInferenceTurns allows three, so the question and some history still fit.
    public static func byteBudget(contextTokens: Int) -> Int {
        max(600, (contextTokens - 1024) * 2)
    }
}
