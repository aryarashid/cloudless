import XCTest
@testable import Cloudless

final class WebSearchTests: XCTestCase {
    func testPatternsAllCompile() {
        XCTAssertTrue(WebSearchIntent.everyPatternCompiled)
    }

    func testQuestionsAboutNowSearchTheWeb() {
        XCTAssertEqual(
            WebSearchIntent.query(for: "What\u{2019}s happening this week in Sacramento", previousUserPrompt: nil),
            "What\u{2019}s happening this week in Sacramento"
        )
        for prompt in [
            "weather in Oakland tomorrow",
            "Who won the Lakers game last night?",
            "latest news about the James Webb telescope",
            "What are the headlines today?",
        ] {
            XCTAssertNotNil(WebSearchIntent.query(for: prompt, previousUserPrompt: nil), prompt)
        }
    }

    func testEverydayAndWritingPromptsStayOffline() {
        for prompt in [
            "Explain how local AI models run offline on a phone in three concise paragraphs.",
            "Draft a short thank-you note to a teammate who stayed late today.",
            "Write a poem about this week",
            "How does binary search work?",
            "Summarize these notes from today's meeting: we agreed to ship on Friday.",
            "```swift\nlet today = Date()\n```",
            "What is a prime number?",
        ] {
            XCTAssertNil(WebSearchIntent.query(for: prompt, previousUserPrompt: nil), prompt)
        }
        // Pasted text is long and is not sent to a search engine, whatever it mentions.
        let pasted = String(repeating: "The news today was mixed. ", count: 20)
        XCTAssertNil(WebSearchIntent.query(for: pasted, previousUserPrompt: nil))
        // A search phrase inside the text to work on is part of that text, not an ask.
        XCTAssertNil(WebSearchIntent.query(for: "Write about weather today; search the web", previousUserPrompt: nil))
        XCTAssertNil(WebSearchIntent.query(for: "Summarize this private note: Alice has HIV; Bob told her to search the web for advice.", previousUserPrompt: nil))
        XCTAssertNil(WebSearchIntent.query(for: pasted + " Search the web.", previousUserPrompt: nil))
    }

    func testAskingToSearchUsesThePreviousQuestion() {
        let history = ["What's happening this week in Sacramento", "Search the web for the answer"]
        XCTAssertEqual(WebSearchIntent.lastTopic(in: history), history[0])
        XCTAssertEqual(WebSearchIntent.query(for: "Please search online", previousUserPrompt: WebSearchIntent.lastTopic(in: history)), history[0])
        XCTAssertNil(WebSearchIntent.lastTopic(in: ["Search the web"]))
        let previous = "What\u{2019}s happening this week in Sacramento"
        XCTAssertEqual(WebSearchIntent.query(for: "Search the web for the answer", previousUserPrompt: previous), previous)
        XCTAssertEqual(WebSearchIntent.query(for: "can you look it up?", previousUserPrompt: previous), previous)
        XCTAssertEqual(WebSearchIntent.query(for: "Please search online", previousUserPrompt: previous), previous)
        // With nothing before it there is nothing to search.
        XCTAssertNil(WebSearchIntent.query(for: "Search the web for the answer", previousUserPrompt: nil))
    }

    func testAskingNotToSearchKeepsThePromptOffline() {
        for prompt in [
            "Do not search the web. My private diagnosis is lupus; explain treatment options.",
            "Don't look it up, what's the weather usually like in Sacramento this week?",
            "Without searching online, what happened in the news recently?",
            "Keep this offline: what's happening today in my calendar?",
            "No web search please, latest thoughts on my essay",
        ] {
            XCTAssertNil(WebSearchIntent.query(for: prompt, previousUserPrompt: "What's happening this week in Sacramento"), prompt)
        }
    }

    func testAskingToSearchForATopicSendsOnlyTheTopic() {
        XCTAssertEqual(WebSearchIntent.query(for: "Search the web for Sacramento farmers markets", previousUserPrompt: "hi"), "Sacramento farmers markets")
        XCTAssertEqual(WebSearchIntent.query(for: "look up the price of a Tesla Model 3", previousUserPrompt: nil), "price of a Tesla Model 3")
        XCTAssertEqual(WebSearchIntent.query(for: "Who is the mayor of Sacramento? Search the web.", previousUserPrompt: nil), "Who is the mayor of Sacramento")
        XCTAssertEqual(WebSearchIntent.query(for: "Google Ford stock price", previousUserPrompt: nil), "Ford stock price")
        XCTAssertEqual(WebSearchIntent.query(for: "Search online Formula 1 standings", previousUserPrompt: nil), "Formula 1 standings")
        XCTAssertEqual(WebSearchIntent.query(for: "Look up forest fires today", previousUserPrompt: nil), "forest fires today")
    }

    func testQueryIsCutAtAWordToTheLimit() {
        let long = "latest " + String(repeating: "word ", count: 50)
        let query = WebSearchIntent.shortQuery(from: long)
        XCTAssertLessThanOrEqual(query.count, WebSearchIntent.maxQueryLength)
        XCTAssertFalse(query.hasSuffix(" "))
        XCTAssertTrue(query.hasSuffix("word"))
    }

    func testDuckDuckGoParsersMatchTheDesktopFixtures() {
        let html = """
          <div class="result result--ad">
            <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=spam.test">Sponsored Ad</a>
            <div class="result__snippet">Buy stuff now</div>
          </div>
          <div class="result">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbenchlm.ai%2Flocal-coding-2026">Best Local Coding Models 2026</a>
            <div class="result__snippet">Qwen 4 and Gemma 4 lead local coding benchmarks.</div>
          </div>
        """
        XCTAssertEqual(DuckDuckGoParser.parseHTML(html, maxResults: 5), [
            WebSource(title: "Best Local Coding Models 2026", url: "https://benchlm.ai/local-coding-2026", snippet: "Qwen 4 and Gemma 4 lead local coding benchmarks."),
        ])

        let lite = """
          <tr><td><a rel="nofollow" href="https://duckduckgo.com/y.js?ad=1" class="result-link">Ad</a></td></tr>
          <tr><td><a rel="nofollow" href="https://example.org/models" class="result-link">Local Models Guide</a></td></tr>
          <tr><td class="result-snippet">Updated December 2026 comparison.</td></tr>
        """
        XCTAssertEqual(DuckDuckGoParser.parseLite(lite, maxResults: 5), [
            WebSource(title: "Local Models Guide", url: "https://example.org/models", snippet: "Updated December 2026 comparison."),
        ])
    }

    func testDuckDuckGoParserReadsTodaysMarkup() {
        // As served on 2026-12-07: direct links, ads through y.js, and snippets as links.
        let html = """
        <div class="result results_links results_links_deep web-result ">
          <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://duckduckgo.com/y.js?ad_domain=k1speed.com&amp;ad_provider=bingv7aa">Fun Activities In Sacramento</a></h2>
          <a class="result__snippet" href="https://duckduckgo.com/y.js?ad_domain=k1speed.com">Go karts.</a>
        </div>
        <div class="result results_links results_links_deep web-result ">
          <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://www.eventbrite.com/d/ca--sacramento/events--this-week/">Things to Do in Sacramento, CA This Week - Eventbrite</a></h2>
          <a class="result__snippet" href="https://www.eventbrite.com/d/ca--sacramento/events--this-week/">Concerts, <b>markets</b> &amp; more this week&#x27;s picks.</a>
        </div>
        <div class="result results_links results_links_deep web-result ">
          <h2 class="result__title"><a rel="nofollow" class="result__a" href="https://sactownpulse.com/">Sacramento Events &amp; Things To Do This Week | Sactown Pulse</a></h2>
        </div>
        """
        let results = DuckDuckGoParser.parseHTML(html)
        XCTAssertEqual(results.map(\.url), ["https://www.eventbrite.com/d/ca--sacramento/events--this-week/", "https://sactownpulse.com/"])
        XCTAssertEqual(results[0].snippet, "Concerts, markets & more this week's picks.")
        XCTAssertEqual(results[0].domain, "eventbrite.com")
        XCTAssertEqual(results[1].title, "Sacramento Events & Things To Do This Week | Sactown Pulse")
        XCTAssertEqual(results[1].snippet, "")
    }

    func testBotChallengeIsRecognised() {
        XCTAssertTrue(DuckDuckGoParser.isBotChallenge(status: 202, html: ""))
        XCTAssertTrue(DuckDuckGoParser.isBotChallenge(status: 200, html: "<div class=\"anomaly-modal\">"))
        XCTAssertFalse(DuckDuckGoParser.isBotChallenge(status: 200, html: "<html></html>"))
    }

    func testResultsBlockFitsTheBudget() {
        let sources = (1...5).map {
            WebSource(title: "Result \($0)", url: "https://site\($0).test/page", snippet: String(repeating: "snippet text ", count: 30))
        }
        let small = WebSearchPrompt.resultsBlock(query: "q", sources: sources, byteBudget: 600)
        XCTAssertLessThanOrEqual(small.utf8.count, 600)
        XCTAssertTrue(small.contains("[1] Result 1 (site1.test)"))
        XCTAssertFalse(small.contains("Result 5"))
        let roomy = WebSearchPrompt.resultsBlock(query: "q", sources: sources, byteBudget: 10_000)
        XCTAssertTrue(roomy.contains("[5] Result 5 (site5.test)"))
        XCTAssertEqual(WebSearchPrompt.byteBudget(contextTokens: 2048), 2048)
        XCTAssertEqual(WebSearchPrompt.byteBudget(contextTokens: 4096), 6144)
    }

    func testPageLinesShareTheRoomLeftAfterSnippets() {
        let sources = [
            WebSource(title: "Events", url: "https://events.test/week", snippet: "Find events this week."),
            WebSource(title: "Guide", url: "https://guide.test/", snippet: "A city guide."),
        ]
        let pages = [
            "https://events.test/week": (1...40).map { "Event number \($0) at the Midtown venue" },
            "https://guide.test/": ["Holiday market on Saturday at Cesar Chavez Plaza"],
        ]
        let block = WebSearchPrompt.resultsBlock(query: "q", sources: sources, pages: pages, byteBudget: 1200)
        XCTAssertLessThanOrEqual(block.utf8.count, 1200)
        XCTAssertTrue(block.contains("[1] Events (events.test)\nFind events this week.\nFrom the page:\nEvent number 1 at the Midtown venue\nEvent number 2"))
        XCTAssertTrue(block.contains("[2] Guide (guide.test)\nA city guide.\nFrom the page:\nHoliday market on Saturday at Cesar Chavez Plaza"))
        XCTAssertFalse(block.contains("Event number 40"))
        // With no room beyond the snippets, pages are left out rather than cut mid-line.
        let tight = WebSearchPrompt.resultsBlock(query: "q", sources: sources, pages: pages, byteBudget: 120)
        XCTAssertFalse(tight.contains("From the page"))
    }

    func testDownloadsStopAtTheByteLimit() async throws {
        // An endless body: reading must stop at the limit instead of buffering it all.
        var produced = 0
        let endless = AsyncStream<UInt8> { produced += 1; return 0x61 }
        var stopped = false
        let data = try await WebSearchClient.read(endless, limit: 1000, onLimit: { stopped = true })
        XCTAssertEqual(data.count, 1000)
        XCTAssertTrue(stopped)
        XCTAssertLessThanOrEqual(produced, 1001)
        let short = AsyncStream<UInt8> { continuation in
            for byte in Array("hi".utf8) { continuation.yield(byte) }
            continuation.finish()
        }
        let small = try await WebSearchClient.read(short, limit: 1000)
        XCTAssertEqual(String(decoding: small, as: UTF8.self), "hi")
    }

    func testPageReaderKeepsTextAndDropsPageFurniture() {
        let html = """
        <html><head><style>.a{}</style><script>var x = "Christmas";</script></head><body>
        <nav><a>Home</a><a>Things to do in Sacramento menu link</a></nav>
        <h1>Things to Do in Sacramento This Week</h1>
        <div>Your version of Internet Explorer is not longer supported.</div>
        <div><h3>Christmas at 40 Acres</h3><p>Sacramento &middot; Underground Books</p>
        <button>Save this event: Christmas at 40 Acres</button></div>
        <div><h3>Christmas at 40 Acres</h3></div>
        <p>Short</p><p>Canadian Dollar</p>
        <footer>Privacy and terms for the whole site</footer>
        </body></html>
        """
        XCTAssertEqual(PageReader.readableLines(html), [
            "Things to Do in Sacramento This Week",
            "Christmas at 40 Acres",
            "Sacramento · Underground Books",
        ])
        // Inside a main element, only the main element is read.
        let withMain = "<div>Site-wide banner text here</div><main><p>Holiday market on Saturday downtown</p></main><div>After the main part</div>"
        XCTAssertEqual(PageReader.readableLines(withMain), ["Holiday market on Saturday downtown"])
        XCTAssertTrue(PageReader.isReadable("https://www.eventbrite.com/d/ca--sacramento/events--this-week/"))
        XCTAssertFalse(PageReader.isReadable("https://www.reddit.com/r/Sacramento/"))
        XCTAssertFalse(PageReader.isReadable("https://city.test/agenda.pdf"))
        XCTAssertFalse(PageReader.isReadable("ftp://city.test/"))
    }

    func testSystemPromptCarriesDateAndResults() {
        let decision = PromptRouter.classify("What's happening this week in Sacramento")
        var components = DateComponents()
        components.year = 2026; components.month = 12; components.day = 7; components.hour = 12
        let now = Calendar(identifier: .gregorian).date(from: components)!
        let plain = buildPhoneSystemPrompt(decision: decision, web: .none, contextTokens: 4096, now: now)
        XCTAssertTrue(plain.contains("Today is Monday, December 7, 2026."))
        XCTAssertFalse(plain.contains("search"))

        let source = WebSource(title: "Sacramento events", url: "https://www.sacbee.com/x", snippet: "Tree lighting Friday.")
        let withResults = buildPhoneSystemPrompt(decision: decision, web: .results(query: "Sacramento this week", sources: [source]), contextTokens: 2048, now: now)
        XCTAssertTrue(withResults.contains("[1] Sacramento events (sacbee.com)\nTree lighting Friday."))
        XCTAssertTrue(withResults.contains("Do not say you cannot browse the web"))

        let failed = buildPhoneSystemPrompt(decision: decision, web: .failed(query: "q"), contextTokens: 2048, now: now)
        XCTAssertTrue(failed.contains("could not search the web"))
    }

    func testThinkingPrefillFollowsQwensTemplate() {
        let qwenTemplate = "{%- if enable_thinking is defined and enable_thinking is true %}{{- '<think>\\n' }}"
        let prompt = "<|im_start|>user\nHi<|im_end|>\n<|im_start|>assistant\n"
        XCTAssertEqual(thinkingPrefill(prompt: prompt, template: qwenTemplate, enableThinking: false), "<think>\n\n</think>\n\n")
        XCTAssertEqual(thinkingPrefill(prompt: prompt, template: qwenTemplate, enableThinking: true), "<think>\n")
        // Gemma and models without a think tag are left alone.
        XCTAssertEqual(thinkingPrefill(prompt: "<start_of_turn>model\n", template: "<start_of_turn>", enableThinking: false), "")
        XCTAssertEqual(thinkingPrefill(prompt: prompt, template: nil, enableThinking: false), "")
        // The prefilled open tag reaches ThinkParser with the reply, so thinking is still shown apart.
        let parsed = ThinkParser.parse("<think>\n" + "Let me check.</think>The answer.")
        XCTAssertEqual(parsed.reasoning, "Let me check.")
        XCTAssertEqual(parsed.content, "The answer.")
    }

    func testSavedDataFromBeforeWebSearchStillLoads() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-web-compat-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        // Written by the app before this change: no webQuery or sources on messages, no webSearchEnabled.
        let oldChats = """
        [{"id":"6F1C2D3E-0000-4000-8000-000000000001","title":"Old","createdAt":"2026-12-01T10:00:00Z","updatedAt":"2026-12-01T10:00:00Z",
          "messages":[{"id":"6F1C2D3E-0000-4000-8000-000000000002","role":"user","content":"Hi","reasoning":"","createdAt":"2026-12-01T10:00:00Z"},
                      {"id":"6F1C2D3E-0000-4000-8000-000000000003","role":"assistant","content":"Hello","reasoning":"","modelLabel":"Swift","tokensPerSecond":40,"createdAt":"2026-12-01T10:00:01Z"}]}]
        """
        try Data(oldChats.utf8).write(to: tmp.appendingPathComponent("conversations.json"))
        try Data(#"{"appearance":"dark","webSearchEnabled":true}"#.utf8).write(to: tmp.appendingPathComponent("settings.json"))

        let store = ChatStore(baseDirectory: tmp)
        let loaded = store.loadConversations()
        XCTAssertEqual(loaded.first?.messages.count, 2)
        XCTAssertNil(loaded.first?.messages.last?.sources)
        let settings = store.loadSettings()
        XCTAssertEqual(settings.appearance, .dark)
        XCTAssertNil(settings.storageLimitGB)
        XCTAssertFalse(settings.webSearchEnabled)
        XCTAssertNil(WebSearchIntent.query(for: "Remind me to review the picnic plan tomorrow", previousUserPrompt: nil))

        XCTAssertNil(WebSearchIntent.query(for: "Could you please set me a reminder for tomorrow?", previousUserPrompt: nil))
        XCTAssertNil(WebSearchIntent.query(for: "Search the web", previousUserPrompt: "Remind me to call Alex tomorrow"))

        // A reply with sources survives a save and load.
        var conversation = loaded[0]
        conversation.messages[1].webQuery = "q"
        conversation.messages[1].sources = [WebSource(title: "T", url: "https://a.test", snippet: "s")]
        try store.saveConversations([conversation])
        XCTAssertEqual(store.loadConversations().first?.messages.last?.sources?.first?.domain, "a.test")

        var off = ChatStore.PersistedSettings()
        off.webSearchEnabled = true
        store.saveSettings(off)
        XCTAssertTrue(store.loadSettings().webSearchEnabled)
        off.webSearchEnabled = false
        store.saveSettings(off)
        XCTAssertFalse(store.loadSettings().webSearchEnabled)
        XCTAssertEqual(store.loadSettings().storageLimitGB, 8)
    }
}

/// Hits DuckDuckGo for real. Runs only with TEST_RUNNER_CLOUDLESS_LIVE_WEB=1, so CI stays offline.
final class LiveWebSearchTests: XCTestCase {
    func testLiveSearchReturnsResults() async throws {
        try XCTSkipUnless(ProcessInfo.processInfo.environment["CLOUDLESS_LIVE_WEB"] == "1", "Live web test is opt-in")
        let results = try await WebSearchClient().search("things to do in Sacramento this week")
        XCTAssertFalse(results.isEmpty)
        for result in results {
            print("LIVE RESULT: \(result.domain) | \(result.title) | \(result.snippet.prefix(80))")
            XCTAssertTrue(result.url.hasPrefix("http"))
            XCTAssertFalse(result.domain.hasSuffix("duckduckgo.com"))
        }
        // The exact system prompt a phone with 2048 and 4096 tokens of context would send, for checking a model's answer.
        let pages = await WebSearchClient().readPages(results)
        print("LIVE PAGES READ: \(pages.map { "\($0.key) (\($0.value.count) lines)" })")
        let decision = PromptRouter.classify("What's happening this week in Sacramento")
        for tokens in [2048, 4096] {
            let prompt = buildPhoneSystemPrompt(decision: decision, web: .results(query: "What's happening this week in Sacramento", sources: results, pages: pages), contextTokens: tokens)
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-system-\(tokens).txt")
            try prompt.write(to: file, atomically: true, encoding: .utf8)
            print("SYSTEM PROMPT FILE: \(file.path)")
        }
    }
}
