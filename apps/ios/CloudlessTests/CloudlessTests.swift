import XCTest
@testable import Cloudless

final class CloudlessTests: XCTestCase {
    func testEmptyAssistantCleanupPreservesUserAndPartialReplies() {
        let user = ChatMessage(role: .user, content: "Hello")
        let empty = ChatMessage(role: .assistant, content: "")
        XCTAssertEqual(dropEmptyAssistantMessage([user, empty], messageID: empty.id), [user])
        XCTAssertEqual(dropEmptyAssistantMessage([user], messageID: user.id), [user])
        for partial in [ChatMessage(role: .assistant, content: "Hi"), ChatMessage(role: .assistant, content: "", reasoning: "Thinking")] {
            XCTAssertEqual(dropEmptyAssistantMessage([user, partial], messageID: partial.id), [user, partial])
        }
    }

    @MainActor
    func testReplyLeftEmptyByAnInterruptedRunIsDroppedOnLoad() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-placeholder-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = ChatStore(baseDirectory: tmp)
        try store.saveConversations([
            Conversation(title: "Trip", messages: [ChatMessage(role: .user, content: "Plan a trip"), ChatMessage(role: .assistant, content: "")]),
            Conversation(title: "Thinking", messages: [ChatMessage(role: .user, content: "Why?"), ChatMessage(role: .assistant, content: "", reasoning: "Working")]),
        ])
        let vm = CloudlessViewModel(store: store)
        XCTAssertEqual(vm.conversations.first { $0.title == "Trip" }?.messages.map(\.role), [.user])
        // A reply that only got as far as thinking is kept.
        XCTAssertEqual(vm.conversations.first { $0.title == "Thinking" }?.messages.map(\.role), [.user, .assistant])
    }

    func testThinkingOnlyReplyOffersRegenerateButNotCopy() {
        let thinkingOnly = ReplyActions(content: "", reasoning: "Working", isLastAssistant: true, isStreaming: false)
        XCTAssertTrue(thinkingOnly.regenerate)
        XCTAssertFalse(thinkingOnly.copy)
        XCTAssertTrue(thinkingOnly.any)

        let answered = ReplyActions(content: "Hi", reasoning: "", isLastAssistant: true, isStreaming: false)
        XCTAssertTrue(answered.copy)
        XCTAssertTrue(answered.regenerate)
        let earlier = ReplyActions(content: "Hi", reasoning: "", isLastAssistant: false, isStreaming: false)
        XCTAssertTrue(earlier.copy)
        XCTAssertFalse(earlier.regenerate)

        // Nothing is offered while a reply is still arriving, or for a reply with nothing in it.
        XCTAssertFalse(ReplyActions(content: "Hi", reasoning: "Working", isLastAssistant: true, isStreaming: true).any)
        XCTAssertFalse(ReplyActions(content: "", reasoning: "", isLastAssistant: true, isStreaming: false).any)
    }

    func testChatEndingWithAQuestionOffersTryAgain() {
        let question = ChatMessage(role: .user, content: "Plan a trip")
        let reply = ChatMessage(role: .assistant, content: "Start in Lisbon.")
        let followUp = ChatMessage(role: .user, content: "And after that?")

        XCTAssertTrue(offersTryAgain(messages: [question], isGenerating: false))
        XCTAssertTrue(offersTryAgain(messages: [question, reply, followUp], isGenerating: false))

        // A chat that ends with a reply has its own Regenerate, and an empty chat has nothing to ask again.
        XCTAssertFalse(offersTryAgain(messages: [question, reply], isGenerating: false))
        XCTAssertFalse(offersTryAgain(messages: [], isGenerating: false))
        // Nothing is offered while a reply is on its way.
        XCTAssertFalse(offersTryAgain(messages: [question], isGenerating: true))
        XCTAssertFalse(offersTryAgain(messages: [question, reply], isGenerating: true))
    }

    @MainActor
    func testTryAgainOnAnUnansweredQuestionAsksItOnceAndOpensSettingsWithNoModel() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-tryagain-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = ChatStore(baseDirectory: tmp)
        // The app was closed before the first word, so the reply was saved empty.
        let conv = Conversation(
            title: "Trip",
            messages: [ChatMessage(role: .user, content: "Plan a trip"), ChatMessage(role: .assistant, content: "")]
        )
        try store.saveConversations([conv])

        let vm = CloudlessViewModel(store: store)
        XCTAssertTrue(offersTryAgain(messages: vm.activeConversation?.messages ?? [], isGenerating: vm.isGenerating))

        // With no model installed the chat is left alone and Settings opens.
        vm.regenerateLastReply()
        XCTAssertTrue(vm.showSettings)
        XCTAssertEqual(vm.activeConversation?.messages.map(\.content), ["Plan a trip"])
        XCTAssertTrue(offersTryAgain(messages: vm.activeConversation?.messages ?? [], isGenerating: vm.isGenerating))

        // With a model the question is asked again once, not added a second time.
        vm.showSettings = false
        vm.installedModelIDs = ["qwen3.5-2b"]
        vm.regenerateLastReply()
        XCTAssertEqual(vm.activeConversation?.messages.map(\.role), [.user, .assistant])
        XCTAssertEqual(vm.activeConversation?.messages.first?.content, "Plan a trip")
        XCTAssertFalse(offersTryAgain(messages: vm.activeConversation?.messages ?? [], isGenerating: vm.isGenerating))
        vm.stopGeneration()
    }

    func testChatStoreRemovesStalePartialDownloadsOnStartup() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-stale-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let cache = tmp.appendingPathComponent("Caches")
        try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
        let stale = cache.appendingPathComponent("model-attempt.part")
        let kept = cache.appendingPathComponent("keep.txt")
        try Data("partial".utf8).write(to: stale)
        try Data("keep".utf8).write(to: kept)
        _ = ChatStore(baseDirectory: tmp)
        XCTAssertFalse(FileManager.default.fileExists(atPath: stale.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: kept.path))
    }

    func testDownloadSpeedHoldsItsLastReadingBetweenSamples() {
        let start = Date(timeIntervalSince1970: 1_000)
        var sampler = DownloadSpeedSampler(start: start)
        // Nothing has been measured in the first quarter second.
        XCTAssertEqual(sampler.speed(totalBytesWritten: 100_000, now: start.addingTimeInterval(0.1)), 0)
        XCTAssertEqual(sampler.speed(totalBytesWritten: 1_000_000, now: start.addingTimeInterval(0.5)), 2_000_000, accuracy: 1)
        // 50 ms later no new sample is due, so the last reading is reported, not zero.
        XCTAssertEqual(sampler.speed(totalBytesWritten: 1_100_000, now: start.addingTimeInterval(0.55)), 2_000_000, accuracy: 1)
        XCTAssertEqual(sampler.speed(totalBytesWritten: 2_500_000, now: start.addingTimeInterval(1.0)), 3_000_000, accuracy: 1)
    }

    func testCatalogSizeUsesBinaryUnits() {
        XCTAssertEqual(MobileCatalog.model(id: "qwen3.5-4b")?.formattedSize, "2.55 GB")
        XCTAssertEqual(formatBytes(0), "0 B")
        XCTAssertEqual(formatBytes(1024), "1 KB")
        XCTAssertEqual(formatBytes(1_048_576), "1.0 MB")
    }

    @MainActor
    func testStatusCaptionUsesSingularAndPluralSentences() {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-caption-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let vm = CloudlessViewModel(store: ChatStore(baseDirectory: tmp))
        vm.installedModelIDs = ["qwen3.5-2b"]
        XCTAssertEqual(vm.statusCaption, "1 local model ready. Your chats stay on this device.")
        vm.installedModelIDs.insert("qwen3.5-4b")
        XCTAssertEqual(vm.statusCaption, "2 local models ready. Your chats stay on this device.")
    }

    func testMutedAndWarningTextMeetContrastOnTheirBackgrounds() {
        func luminance(_ color: UIColor) -> Double {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            color.getRed(&r, green: &g, blue: &b, alpha: &a)
            func linear(_ c: CGFloat) -> Double {
                c <= 0.04045 ? Double(c) / 12.92 : pow((Double(c) + 0.055) / 1.055, 2.4)
            }
            return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
        }
        func contrast(_ a: UIColor, _ b: UIColor) -> Double {
            let (la, lb) = (luminance(a), luminance(b))
            return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)
        }
        // Chat screens sit on canvas and surface. Settings and Conversations are sheets,
        // whose list rows use the lighter elevated background in dark mode.
        let appearances: [(String, UITraitCollection)] = [
            ("light", UITraitCollection { $0.userInterfaceStyle = .light }),
            ("dark", UITraitCollection { $0.userInterfaceStyle = .dark }),
            ("dark sheet", UITraitCollection { $0.userInterfaceStyle = .dark; $0.userInterfaceLevel = .elevated }),
        ]
        let backgrounds: [(String, UIColor)] = [
            ("canvas", UIColor(CloudlessTheme.canvas)),
            ("surface", UIColor(CloudlessTheme.surface)),
            ("list row", .secondarySystemGroupedBackground),
        ]
        let texts: [(String, UIColor)] = [
            ("inkMuted", UIColor(CloudlessTheme.inkMuted)),
            ("warningText", UIColor(CloudlessTheme.warningText)),
        ]
        for (appearance, traits) in appearances {
            for (backgroundName, background) in backgrounds {
                for (textName, text) in texts {
                    let ratio = contrast(text.resolvedColor(with: traits), background.resolvedColor(with: traits))
                    XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(textName) on \(backgroundName), \(appearance)")
                }
            }
        }
    }

    func testCatalogPinsAndDigestsAreValidHex() {
        XCTAssertGreaterThanOrEqual(MobileCatalog.all.count, 4)
        for model in MobileCatalog.all {
            XCTAssertEqual(model.hfRevision.count, 40, "\(model.id) revision must be 40-char git SHA")
            XCTAssertEqual(model.sha256.count, 64, "\(model.id) sha256 must be 64 hex chars")
            XCTAssertTrue(model.downloadURL.absoluteString.contains(model.hfRevision))
            XCTAssertGreaterThan(model.sizeBytes, 100_000_000)
        }
    }

    func testHardwareRecommendationsScaleWithRAM() {
        XCTAssertEqual(MobileCatalog.recommendedModelIDs(ramGB: 4), ["qwen3.5-0.8b"])
        XCTAssertEqual(MobileCatalog.recommendedModelIDs(ramGB: 6), ["qwen3.5-0.8b", "qwen3.5-2b"])
        XCTAssertEqual(MobileCatalog.recommendedModelIDs(ramGB: 8), ["qwen3.5-2b", "qwen3.5-4b"])
    }

    func testPromptRouterClassifiesQuickReasoningAndCharts() {
        XCTAssertEqual(PromptRouter.classify("What is the capital of Japan?").role, .fast)
        XCTAssertEqual(PromptRouter.classify("Compute 17 * 23 and explain").role, .smart)
        XCTAssertTrue(PromptRouter.classify("Plot quarterly solar output as a line chart").wantsChart)
        XCTAssertFalse(PromptRouter.classify("Write a thank-you note to Alex for making the chart.").wantsChart)
        XCTAssertFalse(PromptRouter.classify("What is a pie chart?").wantsChart)
    }

    func testPromptRouterMatchesHintsAsWholeWords() {
        // "graph" inside paragraph or biography, "rust" inside trust and "prove" inside improve are not hints.
        for quick in ["Shorten this paragraph", "Who wrote the biography of Steve Jobs?", "Do you trust me?", "How do I improve my sleep?", "Proofread this"] {
            let decision = PromptRouter.classify(quick)
            XCTAssertFalse(decision.wantsChart, quick)
            XCTAssertEqual(decision.role, .fast, quick)
        }
        let explainStarter = PromptRouter.classify("Explain how cryptographic SHA-256 verification protects downloaded files in three concise paragraphs.")
        XCTAssertFalse(explainStarter.wantsChart)
        XCTAssertEqual(explainStarter.role, .balanced)

        // Real chart and reasoning requests route as before, including plurals and "C++".
        let chartStarter = "Plot these quarterly figures as a cloudless-chart line chart with a short title and one-line takeaway: Solar (GW): Q1 82, Q2 104, Q3 118, Q4 146; Wind (GW): Q1 24, Q2 29, Q3 31, Q4 38."
        for chart in [chartStarter, "Draw a graph of monthly rainfall", "Show two charts of sales by region", "Give me the KPIs for Q4"] {
            XCTAssertTrue(PromptRouter.classify(chart).wantsChart, chart)
        }
        for deep in ["Prove that the square root of 2 is irrational", "Write a Rust function", "Is C++ faster than Java?", "Think it through step by step", "Why does this give two errors?"] {
            XCTAssertEqual(PromptRouter.classify(deep).role, .smart, deep)
        }
    }

    func testPromptRouterMatchesHintsWithEndingsNumbersAndOtherScripts() {
        // A hint keeps working with a common ending, a digit after it, or text in another script beside it.
        for chart in ["Try plotting rainfall by month", "Sales plotted by region", "Graphing my runs this year", "Charting the budget", "把销售额画成chart图"] {
            XCTAssertTrue(PromptRouter.classify(chart).wantsChart, chart)
        }
        for deep in [
            "Help with debugging this", "Still fixing the login", "Two small fixes needed", "It was fixed, then broke",
            "Refactoring the cart", "A SwiftUI list question", "MySQL or PostgreSQL?", "Why is SQLite slow?",
            "Is python3 installed?", "这个bug怎么修", "Two regexes for dates", "We compared both"
        ] {
            XCTAssertEqual(PromptRouter.classify(deep).role, .smart, deep)
        }
        // A hint inside a longer word still does not count.
        for quick in ["Is it a matplotlib thing?", "What is GraphQL?", "Draw me a flowchart", "A prefix question", "Fear and terror"] {
            XCTAssertEqual(PromptRouter.classify(quick).role, .fast, quick)
        }
    }

    func testPromptRouterIgnoresHintsInsideAccentedWords() {
        // "bug" in Bugün, "fix" in fixé and "fix" in Präfix sit inside a longer Latin word.
        for quick in [
            "Bug\u{FC}n hava nas\u{131}l?", "Bug\u{FC}nk\u{FC} ma\u{E7} saat ka\u{E7}ta?", "Le prix est fix\u{E9}",
            "Mon v\u{E9}lo est fix\u{E9} au mur", "Les pr\u{E9}fixes en fran\u{E7}ais",
            "Ora fix\u{103} a \u{EE}nt\u{E2}lnirii", "Was ist ein Pr\u{E4}fix?"
        ] {
            let decision = PromptRouter.classify(quick)
            XCTAssertEqual(decision.role, .fast, quick)
            XCTAssertFalse(decision.enableThinking, quick)
            XCTAssertFalse(decision.wantsChart, quick)
        }
        // "plot" in plotů and "graph" in graphène are not chart requests.
        for prose in [
            "Kolik stoj\u{ED} oprava plot\u{16F}?", "Nous avons vu les t\u{E9}l\u{E9}graphes", "Plot\u{EB}soje formularin",
            "Explique le graph\u{E8}ne en deux phrases", "Ky \u{EB}sht\u{EB} nj\u{EB} tekst i plot\u{EB}"
        ] {
            XCTAssertFalse(PromptRouter.classify(prose).wantsChart, prose)
        }
        // An accent typed as a separate combining mark reads the same as the single letter.
        for decomposed in ["fixe\u{301} le prix", "Was ist ein Pra\u{308}fix?"] {
            let decision = PromptRouter.classify(decomposed)
            XCTAssertEqual(decision.role, .fast, decomposed)
            XCTAssertFalse(decision.enableThinking, decomposed)
            XCTAssertFalse(decision.wantsChart, decomposed)
        }
        // A digit or another script beside a hint still counts.
        XCTAssertEqual(PromptRouter.classify("How do I fix this in python3?").role, .smart)
        XCTAssertEqual(PromptRouter.classify("\u{8FD9}\u{4E2A}bug\u{600E}\u{4E48}\u{4FEE}").role, .smart)
        XCTAssertTrue(PromptRouter.classify("What is graph2vec?").wantsChart)
    }

    func testPromptRouterKeepsErrorNamesAndWordsBuiltOnAHint() throws {
        // "TypeError" and "debugger" hold a hint inside a longer word, and still mean code.
        for deep in [
            "Why do I get a TypeError here?", "What does SyntaxError: invalid syntax mean?",
            "Why does the debugger skip my breakpoint?", "How do I test a RegExp in JavaScript?",
            "Is NoSQL faster for this?", "Review my bugfix", "My code is buggy", "Two KeyErrors in the log"
        ] {
            let decision = PromptRouter.classify(deep)
            XCTAssertEqual(decision.role, .smart, deep)
            XCTAssertTrue(decision.enableThinking, deep)
        }
        // "terror" is a word of its own, never an error name.
        for quick in ["The terror of the seas", "Fear and Terror", "TERROR ALERT"] {
            let decision = PromptRouter.classify(quick)
            XCTAssertEqual(decision.role, .fast, quick)
            XCTAssertFalse(decision.enableThinking, quick)
        }
        // The one-word spelling gets the chart, as "scatter plot" does.
        for chart in ["Make a scatterplot of height vs weight", "Draw a boxplot of these scores"] {
            XCTAssertTrue(PromptRouter.classify(chart).wantsChart, chart)
        }
    }

    /// Routes each prompt three ways and expects one answer: as typed here, as read back from the saved
    /// chats (what Try again sends) and as an NSString. A failure prints marks and joiners as U+XXXX.
    private func assertRoutes(_ expected: PromptRoute, _ prompts: [String], file: StaticString = #filePath, line: UInt = #line) {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-router-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = ChatStore(baseDirectory: tmp)
        XCTAssertNoThrow(try store.saveConversations([Conversation(messages: prompts.map { ChatMessage(role: .user, content: $0) })]))
        let saved = store.loadConversations().first?.messages.map(\.content) ?? []
        XCTAssertEqual(saved.map { Array($0.utf16) }, prompts.map { Array($0.utf16) }, "The saved chat holds other text", file: file, line: line)
        for (index, prompt) in prompts.enumerated() {
            let units = Array(prompt.utf16)
            var forms = [("typed", prompt), ("an NSString", NSString(characters: units, length: units.count) as String)]
            if saved.indices.contains(index) {
                forms.append(("a saved chat", saved[index]))
            }
            let shown = prompt.unicodeScalars
                .map { (0x20...0x7E).contains($0.value) ? String($0) : String(format: "<U+%04X>", $0.value) }
                .joined()
            for (storage, text) in forms {
                XCTAssertEqual(PromptRoute(PromptRouter.classify(text)), expected, "\(shown) as \(storage)", file: file, line: line)
            }
        }
    }

    func testPromptRouterReadsErrorNamesInAnyCase() {
        // A capital letter before "Error", and "error" at the start of a longer name.
        assertRoutes(.deep, [
            "Why do I get an OSError here?", "What causes IOError: [Errno 2] No such file?",
            "How do I read an NSError's userInfo?", "requests raises HTTPError on a 404", "urllib gives URLError, why?",
            "OpenAI APIError 500, what now?", "SSLError: certificate verify failed", "Why is my errorMessage undefined?",
            "React ErrorBoundary not catching", "Why do I get an ImportError?", "TimeoutError after 30 seconds"
        ])
        // The same kind of name typed in one case, as people type on a phone.
        assertRoutes(.deep, [
            "why am i getting a keyerror", "why do i get a typeerror here?", "syntaxerror: unexpected token",
            "Why is my TYPEERROR in caps?", "What does perror print?", "img onerror is not firing"
        ])
        // "terror" ends in "error" and is not an error name. "mirror" and the Italian "terrore" do not end in it.
        assertRoutes(.fast, [
            "TERROR ALERT", "Fear and Terror", "The terror of the seas", "Terrors of the deep",
            "Il terrore della notte", "Mirror, mirror on the wall"
        ])
    }

    func testPromptRouterCountsMoreCodeWordsAndOneWordChartNames() {
        assertRoutes(.deep, [
            "Ship a hotfix today?", "What does this FIXME mean?", "git commit --fixup, what does it do?",
            "How do I join two tables in SQLAlchemy?", "psql says role does not exist", "Is SwiftData ready for production?",
            "How do I install rustc on a Mac?", "Is this pythonic?", "Is it proven that P is not NP?", "Disprove this claim",
            "Run the static analyzer on this", "Is this algorithmic trading idea sound?", "Recalculate my mortgage payment"
        ])
        assertRoutes(.chart, [
            "Make a barchart of my spending", "Add a subplot for each month", "Use ggplot to show the trend",
            "Draw a piechart of the budget", "Show a linechart of sales"
        ])
    }

    func testPromptRouterReadsFrenchChartWordsAndToolNames() {
        // The same inputs as the Android test. A plain substring test read these through "graph", "plot" or a
        // hint inside the name, and the whole-word rule lost them.
        assertRoutes(.chart, [
            "Fais-moi un graphique des ventes par mois", "Trace un graphe de la fonction",
            "Dessine des graphiques pour ces chiffres", "Make a barplot of sales by region",
            "Make a lineplot of my weight"
        ])
        // The accented letter is part of the word, so graphene and telegraphs are not charts.
        assertRoutes(.fast, ["Explique le graph\u{E8}ne en deux phrases", "Nous avons vu les t\u{E9}l\u{E9}graphes"])
        assertRoutes(.deep, [
            "How do I update rustup?", "rustfmt keeps changing my code", "kotlinx.serialization is not decoding my JSON",
            "mysqli_connect(): Access denied for user", "How do I use mysqldump?", "How do I connect to MSSQL?",
            "Xdebug is not connecting to VS Code", "How do I set PYTHONPATH?", "MicroPython on an ESP32",
            "IPython or Jupyter?", "How do I use CPython?", "SwiftLint warns about line length"
        ])
    }

    func testPromptRouterRoutesALongRunOfDigitsWithoutDelay() {
        // The same inputs as the Android test. A prompt over the length limit is deep without the sum check,
        // which took seconds on a pasted run of digits.
        let started = Date()
        XCTAssertEqual(PromptRoute(PromptRouter.classify(String(repeating: "7", count: 32_000))), .deep)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2, "a long run of digits took over two seconds")
        // Under the limit a sum is still found.
        XCTAssertEqual(PromptRoute(PromptRouter.classify(String(repeating: "7", count: 200) + " + 1")), .deep)
    }

    func testPromptRouterPatternsAllCompile() {
        // A pattern that does not compile matches nothing in the app, so this is where it shows.
        XCTAssertTrue(PromptRouter.everyPatternCompiled)
    }

    func testPromptRouterMatchesAHintThatDropsItsEBeforeIng() {
        // "prove" becomes "proving" and "calculate" becomes "calculating".
        assertRoutes(.deep, [
            "I am proving a lemma", "Help me with calculating my taxes", "Comparing two phone plans",
            "Analyzing my sleep data", "Deriving the formula by hand"
        ])
        assertRoutes(.chart, ["Visualizing my spending by month"])
        // "proving" inside "Improving" is still not a hint, and "thriving" never was one.
        assertRoutes(.fast, ["Improving my sleep", "A thriving garden"])
    }

    func testPromptRouterKeepsTheRoundOneInputsOfTheAndroidTests() {
        // "Les prefixes en francais" with each accent typed as its own mark.
        assertRoutes(.fast, ["Les pre\u{301}fixes en franc\u{327}ais"])
        assertRoutes(.deep, ["Two KeyErrors in a row"])
    }

    func testPromptRouterReadsArithmeticInAnyDigitsButNotInCJKNumerals() {
        // Superscripts, fractions, Arabic-Indic and full-width digits, and a no-break or narrow space around the sign.
        assertRoutes(.deep, [
            "Solve x\u{B2} + 3x + 2 = 0", "What is \u{BD} + \u{BC}?", "5\u{B2} - 3\u{B2}", "10\u{B3} / 2 = ?",
            "\u{663} + \u{664}", "\u{FF13}+\u{FF14}", "3\u{A0}+\u{A0}4", "12\u{202F}\u{D7}\u{202F}3"
        ])
        // CJK numerals are letters: "can it arrive in three to four days?" and "what is one plus one?".
        assertRoutes(.fast, ["\u{4E09}-\u{56DB}\u{5929}\u{80FD}\u{5230}\u{5417}", "\u{4E00}+\u{4E00}\u{7B49}\u{4E8E}\u{51E0}"])
    }

    func testPromptRouterFindsPlainWordsBeforeAJoinerOrCombiningMark() {
        // "c++" and a code fence, each followed by a joiner.
        assertRoutes(.deep, ["c++\u{200D}", "```\u{200C}"])
        assertRoutes(.balanced, ["write \u{200D}it"])
        // "email" still blocks the chart with a combining mark after it.
        assertRoutes(.fast, ["Plot the email\u{308} chart"])
    }

    func testPromptRouterTrimsTheSameEndCharactersAsAndroid() {
        let a84 = String(repeating: "a", count: 84)
        let a420 = String(repeating: "a", count: 420)
        // One end character more does not push a prompt over a length limit.
        assertRoutes(.fast, [a84 + "\u{85}", a84 + "\u{1F}", "\u{200B}" + a84])
        assertRoutes(.balanced, [a84 + "a", a420 + "\u{85}", "\u{1E}" + a420])
        assertRoutes(.deep, [a420 + "a"])
    }

    func testPromptRouterRoutesTheSameTextTheSameWayHoweverItIsStored() {
        // An error name with the Persian plural ending after a joiner, and one with an emoji selector.
        // assertRoutes sends each as typed, as Try again reads it from the saved chats, and as an NSString.
        assertRoutes(.deep, ["TypeError\u{200C}\u{647}\u{627}", "KeyError\u{FE0F}"])
        // An "e" with its accent as a separate mark is still a letter after "Error", so this is no error name.
        // A keycap "1" is a digit, a selector and an enclosing mark, so no sign follows the digit.
        assertRoutes(.fast, ["aErrore\u{301}", "1\u{FE0F}\u{20E3}+2"])
    }

    func testPromptRouterMeasuresLengthInUTF16UnitsAsAndroidDoes() {
        // 78 characters on screen, 95 UTF-16 units: Thai vowel and tone marks join the letter before them.
        let thai = "วันนี้อากาศเป็นอย่างไรบ้างครับ ช่วยบอกหน่อยว่าควรพกร่มออกไปข้างนอกไหม เพราะฟ้าดูครึ้มมากเลยครับ"
        XCTAssertEqual(thai.count, 78)
        XCTAssertEqual(thai.utf16.count, 95)
        let decision = PromptRouter.classify(thai)
        XCTAssertEqual(decision.role, .balanced)
        XCTAssertFalse(decision.enableThinking)
        XCTAssertFalse(decision.wantsChart)
    }

    func testDownloadSpeedIsHiddenOnceProgressGoesQuiet() {
        let at = Date(timeIntervalSince1970: 5_000)
        let moving = ModelDownloadProgress(modelId: "m", receivedBytes: 10, totalBytes: 100, speedBytesPerSecond: 2_000_000, phase: .downloading, updatedAt: at)
        XCTAssertTrue(moving.showsSpeed(at: at.addingTimeInterval(0.5)))
        // No bytes for two seconds: the last reading is no longer true, so it is not shown.
        XCTAssertFalse(moving.showsSpeed(at: at.addingTimeInterval(2.5)))
        let idle = ModelDownloadProgress(modelId: "m", receivedBytes: 0, totalBytes: 100, speedBytesPerSecond: 0, phase: .downloading, updatedAt: at)
        XCTAssertFalse(idle.showsSpeed(at: at))
        let verifying = ModelDownloadProgress(modelId: "m", receivedBytes: 100, totalBytes: 100, speedBytesPerSecond: 2_000_000, phase: .verifying, updatedAt: at)
        XCTAssertFalse(verifying.showsSpeed(at: at))
    }

    func testChartWithNoTypeIsReadFromItsContent() {
        // Metrics and no type: a KPI card, so the values are shown.
        let metricsOnly = CloudlessChartParser.parseSpec(#"{"title":"Q4","metrics":[{"label":"Revenue","value":"1.2M"}]}"#)
        XCTAssertEqual(metricsOnly?.type, "kpi")
        XCTAssertEqual(metricsOnly?.metrics?.map(\.value), ["1.2M"])
        // Nothing to draw: it stays a JSON block the person can read, not an empty chart.
        let nothing = "```cloudless-chart\n{\"title\":\"Solar\",\"x\":[\"Q1\"],\"y\":[82]}\n```"
        if case .chart? = CloudlessChartParser.splitSegments(nothing).first {
            XCTFail("Expected a code block, not an empty chart")
        }
        XCTAssertNil(CloudlessChartParser.parseSpec(#"{"title":"Empty","series":[{"name":"A","values":[]}]}"#))
        // A stated type is kept as written.
        XCTAssertEqual(CloudlessChartParser.parseSpec(#"{"type":"bar","title":"T","metrics":[{"label":"A","value":1}]}"#)?.type, "bar")
    }

    func testAutoPicksTheSameModelWhateverOrderInstalledModelsArriveIn() {
        let fast = PromptRouter.classify("What is the capital of Japan?")
        let swiftFirst = PromptRouter.pickInstalledModel(for: fast, installedIDs: ["qwen3.5-2b", "qwen3.5-0.8b"])?.id
        let miniFirst = PromptRouter.pickInstalledModel(for: fast, installedIDs: ["qwen3.5-0.8b", "qwen3.5-2b"])?.id
        XCTAssertEqual(swiftFirst, miniFirst)
        // Catalog order, as on Android: the smaller Fast model answers quick questions.
        XCTAssertEqual(swiftFirst, "qwen3.5-0.8b")
    }

    func testThinkParserExtractsReasoningAndFinalReply() {
        let complete = ThinkParser.parse("<think>17 * 23 = 391</think>The answer is 391.")
        XCTAssertEqual(complete.reasoning, "17 * 23 = 391")
        XCTAssertEqual(complete.content, "The answer is 391.")
        XCTAssertFalse(complete.isThinking)

        let streaming = ThinkParser.parse("<think>Working through steps")
        XCTAssertEqual(streaming.reasoning, "Working through steps")
        XCTAssertEqual(streaming.content, "")
        XCTAssertTrue(streaming.isThinking)
    }

    func testUnfinishedChartOnlyShowsProgressWhileStreaming() {
        let block = "```cloudless-chart\n{"
        XCTAssertEqual(CloudlessChartParser.splitSegments(block, isStreaming: true), [.chartBuilding])
        XCTAssertEqual(CloudlessChartParser.splitSegments(block), [.markdown(block)])
    }

    func testChartTableKeepsPrecisionAndDistinguishesMissingFromZero() {
        let series = CloudlessChartSeries(name: "A", values: [1234.567, 0])
        XCTAssertEqual(series.tableValue(at: 0), "1234.567")
        XCTAssertEqual(series.tableValue(at: 1), "0")
        XCTAssertEqual(series.tableValue(at: 2), "–")

        // Very large and very small values stay plain decimals, never exponent notation.
        let wide = CloudlessChartSeries(name: "A", values: [12_500_000, 0.0005, 0.00005, 1e16, -0.00005])
        XCTAssertEqual((0..<5).map { wide.tableValue(at: $0) }, ["12500000", "0.0005", "0.00005", "10000000000000000", "-0.00005"])
    }

    func testChartParserRepairsTrailingCommasAndSplitsSegments() {
        let reply = """
        Here is the quarterly trend:

        ```cloudless-chart
        {
          "type": "line",
          "title": "Renewable Capacity",
          "labels": ["Q1", "Q2",],
          "series": [{"name": "Solar", "values": [82, 104,]}],
          "takeaway": "Steady climb."
        }
        ```

        Solar grew 27% in Q2.
        """
        let segments = CloudlessChartParser.splitSegments(reply)
        XCTAssertEqual(segments.count, 3)
        if case .chart(let spec) = segments[1] {
            XCTAssertEqual(spec.title, "Renewable Capacity")
            XCTAssertEqual(spec.labels, ["Q1", "Q2"])
            XCTAssertEqual(spec.series?.first?.values, [82, 104])
        } else {
            XCTFail("Expected chart segment")
        }
    }

    func testChartParserDrawsChartSpecsInPlainJSONBlocksOnly() {
        let reply = """
        Here it is.
        ```json
        {"type":"line","title":"Output","labels":["Q1","Q2"],"series":[{"name":"Solar","values":[82,104]}]}
        ```
        Then a config example:
        ```json
        {"name":"cloudless","debug":true}
        ```
        """
        let segments = CloudlessChartParser.splitSegments(reply)
        XCTAssertEqual(segments.count, 3)
        XCTAssertEqual(segments.first, .markdown("Here it is."))
        if case .chart(let spec) = segments[1] {
            XCTAssertEqual(spec.title, "Output")
        } else {
            XCTFail("Expected chart segment")
        }
        if case .markdown(let tail) = segments[2] {
            XCTAssertTrue(tail.contains("```json\n{\"name\":\"cloudless\",\"debug\":true}\n```"))
        } else {
            XCTFail("Expected the config block kept as markdown")
        }

        // An unfinished plain JSON block while streaming stays as text, not a chart placeholder.
        XCTAssertEqual(CloudlessChartParser.splitSegments("```json\n{\"type\"", isStreaming: true), [.markdown("```json\n{\"type\"")])
    }

    func testChartParserReadsNumbersAsTextAndKeepsCurlyQuotesInsideStrings() {
        let numericLabels = CloudlessChartParser.parseSpec(#"{"type":"line","title":"Growth","labels":[2021,2022],"series":[{"name":"Users","values":[1,2]}]}"#)
        XCTAssertEqual(numericLabels?.labels, ["2021", "2022"])

        let kpi = CloudlessChartParser.parseSpec(#"{"type":"kpi","title":"Q4","metrics":[{"label":"Revenue","value":1200,"delta":"+8%"},{"label":"Margin","value":12.5,"delta":3}]}"#)
        XCTAssertEqual(kpi?.metrics?.map(\.value), ["1200", "12.5"])
        XCTAssertEqual(kpi?.metrics?.map(\.delta), ["+8%", "3"])

        // No "type" draws a line chart, and an unnamed series gets a numbered name, as on Android.
        let untyped = CloudlessChartParser.parseSpec(#"{"title":"Growth","labels":["A","B"],"series":[{"values":[1,2]},{"name":"Named","values":[3,4]}]}"#)
        XCTAssertEqual(untyped?.type, "line")
        XCTAssertEqual(untyped?.series?.map(\.name), ["Series 1", "Named"])

        // Valid JSON is read as written, so curly quotes inside a title survive.
        let title = "The \u{201C}big three\u{201D} vendors"
        let quoted = "{\"type\":\"bar\",\"title\":\"\(title)\",\"labels\":[\"A\"],\"series\":[{\"name\":\"Share\",\"values\":[40]}]}"
        XCTAssertEqual(CloudlessChartParser.parseSpec(quoted)?.title, title)
        if case .chart? = CloudlessChartParser.splitSegments("```cloudless-chart\n\(quoted)\n```").first {} else {
            XCTFail("Expected a chart, not a JSON code block")
        }

        // Curly quotes written in place of straight ones are still repaired.
        let curly = "{\u{201C}type\u{201D}:\u{201C}bar\u{201D},\u{201C}title\u{201D}:\u{201C}Share\u{201D},\u{201C}labels\u{201D}:[\u{201C}A\u{201D}],\u{201C}series\u{201D}:[{\u{201C}name\u{201D}:\u{201C}S\u{201D},\u{201C}values\u{201D}:[40]}]}"
        XCTAssertEqual(CloudlessChartParser.parseSpec(curly)?.title, "Share")
    }

    func testChatStorePersistsAndSearchesConversations() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-ios-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = ChatStore(baseDirectory: tmp)
        let conv = Conversation(
            title: "Solar planning",
            messages: [ChatMessage(role: .user, content: "Compare lithium iron phosphate batteries")]
        )
        try store.saveConversations([conv])
        let loaded = store.loadConversations()
        XCTAssertEqual(loaded.count, 1)
        XCTAssertEqual(store.search(conversations: loaded, query: "phosphate").count, 1)
        XCTAssertEqual(store.search(conversations: loaded, query: "nonexistent").count, 0)
        let values = try store.baseDirectory.resourceValues(forKeys: [.isExcludedFromBackupKey])
        XCTAssertEqual(values.isExcludedFromBackup, true)
    }

    func testUTF8DrainingPreservesSplitMultiByteEmoji() {
        let emojiBytes = Array("Hi 🚀".utf8)
        // Split right inside the 4-byte rocket scalar (U+1F680).
        var buf = Data(emojiBytes.prefix(emojiBytes.count - 1))
        let first = LlamaEngine.drainValidUTF8(&buf)
        XCTAssertEqual(first, "Hi ")
        XCTAssertEqual(buf.count, 3)
        buf.append(emojiBytes.last!)
        let second = LlamaEngine.drainValidUTF8(&buf)
        XCTAssertEqual(second, "🚀")
        XCTAssertTrue(buf.isEmpty)
    }

    @MainActor
    func testViewModelPreservesDraftsPerConversation() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-draft-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = ChatStore(baseDirectory: tmp)
        let convA = Conversation(title: "Alpha")
        let convB = Conversation(title: "Beta")
        try store.saveConversations([convA, convB])

        let vm = CloudlessViewModel(store: store)
        vm.selectConversation(convA.id)
        vm.composerText = "Draft for Alpha"

        vm.selectConversation(convB.id)
        XCTAssertEqual(vm.composerText, "")
        vm.composerText = "Draft for Beta"

        vm.newChat()
        XCTAssertEqual(vm.composerText, "")
        vm.composerText = "Brand new chat"

        vm.selectConversation(convA.id)
        XCTAssertEqual(vm.composerText, "Draft for Alpha")

        vm.selectConversation(convB.id)
        XCTAssertEqual(vm.composerText, "Draft for Beta")

        vm.deleteConversation(convB.id)
        XCTAssertEqual(vm.composerText, "Brand new chat")
    }

    @MainActor
    func testRegenerateAndStarterPromptsKeepTextTypedInTheComposer() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-regenerate-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        let store = ChatStore(baseDirectory: tmp)
        let conv = Conversation(
            title: "Trip",
            messages: [ChatMessage(role: .user, content: "Plan a trip"), ChatMessage(role: .assistant, content: "Start in Lisbon.")]
        )
        try store.saveConversations([conv])

        let vm = CloudlessViewModel(store: store)
        vm.installedModelIDs = ["qwen3.5-2b"]
        vm.composerText = "follow-up"
        vm.regenerateLastReply()
        XCTAssertEqual(vm.composerText, "follow-up")
        vm.stopGeneration()

        // A starter prompt sent from a new chat keeps the typed text too, and sending that
        // text afterwards leaves nothing behind for the next new chat.
        vm.newChat()
        vm.composerText = "typed first"
        vm.selectConversation(conv.id)
        vm.newChat()
        vm.sendPrompt("Summarize meeting notes")
        XCTAssertEqual(vm.composerText, "typed first")
        vm.stopGeneration()
        vm.sendPrompt()
        XCTAssertEqual(vm.composerText, "")
        vm.stopGeneration()
        vm.newChat()
        XCTAssertEqual(vm.composerText, "")
    }

    func testCorruptConversationsFileIsKeptAsideInsteadOfOverwritten() throws {
        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("cloudless-corrupt-test-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tmp) }
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
        let corrupt = Data(#"[{"id":"4F1C","title":"Trip notes","messages":[{"content":"Book the"#.utf8)
        try corrupt.write(to: tmp.appendingPathComponent("conversations.json"))

        let store = ChatStore(baseDirectory: tmp)
        XCTAssertTrue(store.loadConversations().isEmpty)
        try store.saveConversations([Conversation(title: "New")])

        let backups = try FileManager.default.contentsOfDirectory(atPath: tmp.path)
            .filter { $0.hasPrefix("conversations.corrupt-") }
        XCTAssertEqual(backups.count, 1)
        guard let backup = backups.first else { return }
        XCTAssertEqual(try Data(contentsOf: tmp.appendingPathComponent(backup)), corrupt)
        XCTAssertEqual(store.loadConversations().map(\.title), ["New"])
    }

    func testClipInferenceTurnsKeepsSystemPromptAndLatestQuestion() {
        let long = String(repeating: "x", count: 4_000)
        let turns = [
            InferenceTurn(role: "system", content: "Be concise."),
            InferenceTurn(role: "user", content: long),
            InferenceTurn(role: "assistant", content: long),
            InferenceTurn(role: "user", content: "Short follow-up?"),
        ]
        let clipped = clipInferenceTurns(turns, contextTokens: 2048)
        XCTAssertEqual(clipped.map(\.role), ["system", "user"])
        XCTAssertEqual(clipped.first?.content, "Be concise.")
        XCTAssertEqual(clipped.last?.content, "Short follow-up?")

        // Short histories pass through unchanged.
        let short = [InferenceTurn(role: "user", content: "Hi"), InferenceTurn(role: "assistant", content: "Hello"), InferenceTurn(role: "user", content: "Bye")]
        XCTAssertEqual(clipInferenceTurns(short, contextTokens: 2048).map(\.content), ["Hi", "Hello", "Bye"])

        // Chinese, Japanese and Korean text takes about a token per character, so it is measured in bytes.
        let dense = [
            InferenceTurn(role: "system", content: "Be concise."),
            InferenceTurn(role: "user", content: String(repeating: "日", count: 4_000)),
            InferenceTurn(role: "assistant", content: String(repeating: "本", count: 4_000)),
            InferenceTurn(role: "user", content: "Short follow-up?"),
        ]
        let denseClipped = clipInferenceTurns(dense, contextTokens: 4096)
        XCTAssertEqual(denseClipped.map(\.role), ["system", "user"])
        XCTAssertEqual(denseClipped.last?.content, "Short follow-up?")
    }

    func testAlternateInferenceTurnsDropsLeadingReplyAndJoinsRepeats() {
        // A reply stopped before its first word is removed, leaving two questions in a row.
        let turns = [
            InferenceTurn(role: "system", content: "S"),
            InferenceTurn(role: "assistant", content: "orphan"),
            InferenceTurn(role: "user", content: "First"),
            InferenceTurn(role: "user", content: "Second"),
        ]
        let fixed = alternateInferenceTurns(turns)
        XCTAssertEqual(fixed.map(\.role), ["system", "user"])
        XCTAssertEqual(fixed.last?.content, "First\n\nSecond")
    }
}

/// The four routes of the router rule both phones share. Any other mix of role, thinking and chart is "other".
private enum PromptRoute: String {
    case deep, fast, chart, balanced, other

    init(_ decision: PromptRouteDecision) {
        switch (decision.role, decision.enableThinking, decision.wantsChart) {
        case (.smart, true, false): self = .deep
        case (.fast, false, false): self = .fast
        case (.balanced, false, true): self = .chart
        case (.balanced, false, false): self = .balanced
        default: self = .other
        }
    }
}

private final class RecoveryModelProtocol: URLProtocol {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}
    override func startLoading() {
        let url = request.url!
        let requested = request.value(forHTTPHeaderField: "Range")
        let status: Int
        let body: String
        var headers: [String: String]
        if url.lastPathComponent == "blocked" {
            client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "629145600"])!, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(repeating: 1, count: 128 * 1024))
            return
        } else if url.lastPathComponent == "fallback" {
            status = 200; body = "abcdef"; headers = ["Content-Length": "6"]
        } else if requested == nil {
            status = 200; body = "abc"; headers = ["Content-Length": "6"]
        } else {
            XCTAssertEqual(requested, "bytes=3-")
            status = 206
            body = "def"
            headers = ["Content-Length": "3", "Content-Range": url.lastPathComponent == "invalid" ? "bytes 2-4/6" : "bytes 3-5/6"]
        }
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: headers)!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

extension CloudlessTests {
    private func tinyModel(file: String, id: String = "fixture", size: Int64 = 6) -> MobileModelDefinition {
        MobileModelDefinition(id: id, displayName: "Fixture", shortName: "Fixture", family: "test", role: .fast,
                              tagline: "", description: "", parameterLabel: "", quantization: "", minRamGB: 0, recommendedRamGB: 0,
                              sizeBytes: size, contextLength: 0, hfRepo: "cloudless/test", hfFile: file, hfRevision: "fixture",
                              sha256: "bef57ec7f53a6d40beb640a780a639c83bc29ac8a9816f1fc6c5c6dcd93c4721")
    }

    func testInterruptedDownloadResumesAfterRestartAndValidatesBytes() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = ChatStore(baseDirectory: root)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RecoveryModelProtocol.self]
        let model = tinyModel(file: "resumed")
        do {
            _ = try await ModelDownloader(store: store, configuration: config).download(model, storageLimitGB: nil) { _ in }
            XCTFail("Short response should preserve the partial without installing")
        } catch {}
        store.clearCache()
        let reopened = ChatStore(baseDirectory: root)
        XCTAssertEqual(try Data(contentsOf: reopened.partialFile(model)), Data("abc".utf8))
        let downloader = ModelDownloader(store: reopened, configuration: config)
        do {
            _ = try await downloader.download(tinyModel(file: "invalid"), storageLimitGB: nil) { _ in }
            XCTFail("Mismatched range should preserve the previous bytes")
        } catch {}
        XCTAssertEqual(try Data(contentsOf: reopened.partialFile(model)), Data("abc".utf8))
        let installed = try await downloader.download(model, storageLimitGB: nil) { _ in }
        XCTAssertEqual(try String(contentsOf: installed, encoding: .utf8), "abcdef")
        XCTAssertFalse(FileManager.default.fileExists(atPath: reopened.partialFile(model).path))
        try Data("xxx".utf8).write(to: reopened.partialFile(model))
        do {
            _ = try await downloader.download(model, storageLimitGB: nil) { _ in }
            XCTFail("Bad digest cannot replace the installed file")
        } catch {}
        XCTAssertFalse(FileManager.default.fileExists(atPath: reopened.partialFile(model).path))
        XCTAssertEqual(try String(contentsOf: installed, encoding: .utf8), "abcdef")
        try Data("abc".utf8).write(to: reopened.partialFile(model))
        let full = try await downloader.download(tinyModel(file: "fallback"), storageLimitGB: nil) { _ in }
        XCTAssertEqual(try String(contentsOf: full, encoding: .utf8), "abcdef")
        try Data("abc".utf8).write(to: reopened.partialFile(model))
        try downloader.discardPartial(model)
        XCTAssertEqual(reopened.partialBytes(model), 0)
    }

    func testConcurrentReservationHonorsCapAndPausePreservesBytes() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = ChatStore(baseDirectory: root)
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [RecoveryModelProtocol.self]
        let downloader = ModelDownloader(store: store, configuration: config)
        let first = tinyModel(file: "blocked", id: "first", size: 600 * 1024 * 1024)
        let second = tinyModel(file: "blocked", id: "second", size: 600 * 1024 * 1024)
        let started = expectation(description: "First download wrote its prefix")
        let attempt = UUID()
        let transfer = Task {
            try await downloader.download(first, attemptID: attempt, storageLimitGB: 1) { _ in started.fulfill() }
        }
        await fulfillment(of: [started], timeout: 5)
        do {
            _ = try await downloader.download(second, storageLimitGB: 1) { _ in }
            XCTFail("Concurrent downloads exceed 1 GB")
        } catch ModelDownloadError.storageLimitExceeded(1) {}
        downloader.cancel(attemptID: attempt)
        do { _ = try await transfer.value; XCTFail("A paused model must not publish") }
        catch ModelDownloadError.cancelled {}
        store.clearCache()
        let usage = store.storageUsage(limitGB: 1)
        XCTAssertEqual(usage.cacheBytes, 0)
        XCTAssertEqual(usage.downloadBytes, 128 * 1024)
        XCTAssertEqual(usage.modelStorageBytes, usage.modelsBytes + usage.downloadBytes)
        XCTAssertEqual(store.partialBytes(first), 128 * 1024)
        XCTAssertFalse(store.isModelInstalled(first))
    }

    @MainActor
    func testSettingsFailureKeepsCurrentChoiceAndSupportsRetry() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let store = ChatStore(baseDirectory: root)
        let vm = CloudlessViewModel(store: store)
        vm.updateSettings { $0.webSearchEnabled = true }
        let destination = root.appendingPathComponent("settings.json")
        try fm.removeItem(at: destination)
        try fm.createDirectory(at: destination, withIntermediateDirectories: false)
        vm.updateSettings { $0.webSearchEnabled = false }
        XCTAssertFalse(vm.settings.webSearchEnabled)
        XCTAssertTrue(vm.settingsSaveFailed)
        try fm.removeItem(at: destination)
        vm.retrySettingsSave()
        XCTAssertFalse(vm.settingsSaveFailed)
        XCTAssertTrue(fm.fileExists(atPath: destination.path))
        XCTAssertFalse(store.loadSettings().webSearchEnabled)
    }

    @MainActor
    func testUnsavedPictureCanBeExportedAndRetriedAndDeletionWaitsForCommit() throws {
        let fm = FileManager.default
        let root = fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? fm.removeItem(at: root) }
        let store = ChatStore(baseDirectory: root)
        let message = ChatMessage(role: .assistant, content: "Pending")
        let chat = Conversation(messages: [message])
        try store.saveConversations([chat])
        let vm = CloudlessViewModel(store: store)
        // Simulate a disk error at the picture destination.
        try fm.removeItem(at: store.picturesDirectory)
        try Data().write(to: store.picturesDirectory)
        let source = root.appendingPathComponent("sample.png")
        let bytes = Data([1, 2, 3])
        try bytes.write(to: source)
        vm.pendingPicture = PendingPicture(conversationID: chat.id, messageID: message.id, prompt: "sample")
        vm.finishPicture(at: source)
        XCTAssertNotNil(vm.historySaveError)
        XCTAssertNil(store.loadConversations().first?.messages.first?.pictureFile)
        let name = try XCTUnwrap(vm.conversations.first?.messages.first?.pictureFile)
        let archive = try store.exportArchive(vm.conversations, pendingPictures: vm.pendingPictureData)
        let copy = ChatStore(baseDirectory: root.appendingPathComponent("copy"))
        let added = try copy.restoreArchive(archive, into: [])
        let copied = try XCTUnwrap(added.first?.messages.first?.pictureFile.flatMap(copy.pictureURL(named:)))
        XCTAssertEqual(try Data(contentsOf: copied), bytes)
        try fm.removeItem(at: store.picturesDirectory)
        XCTAssertTrue(vm.saveHistory())
        XCTAssertNil(vm.historySaveError)
        let picture = try XCTUnwrap(store.pictureURL(named: name))
        XCTAssertEqual(try Data(contentsOf: picture), bytes)
        let history = root.appendingPathComponent("conversations.json")
        try fm.removeItem(at: history)
        try fm.createDirectory(at: history, withIntermediateDirectories: true)
        vm.deleteConversation(chat.id)
        XCTAssertNotNil(vm.historySaveError)
        XCTAssertTrue(fm.fileExists(atPath: picture.path))
        try fm.removeItem(at: history)
        XCTAssertTrue(vm.saveHistory())
        XCTAssertFalse(fm.fileExists(atPath: picture.path))
    }

    func testPortableArchivePreservesPicturesAndRollsBackFailedImport() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = ChatStore(baseDirectory: root)
        let fixture = Data(#"{"format":"cloudless-chats","version":1,"pictures":{"example.png":"AQID"},"conversations":[{"id":"6F1C2D3E-0000-4000-8000-000000000001","title":"Shared","createdAt":1000,"updatedAt":2000,"messages":[{"id":"6F1C2D3E-0000-4000-8000-000000000002","role":"assistant","createdAt":2000,"reasoning":"","content":"Example","pictureFile":"example.png"}]}]}"#.utf8)
        let destination = root.appendingPathComponent("conversations.json")
        try FileManager.default.createDirectory(at: destination, withIntermediateDirectories: true)
        XCTAssertThrowsError(try store.restoreArchive(fixture, into: []))
        XCTAssertTrue(try FileManager.default.contentsOfDirectory(atPath: store.picturesDirectory.path).isEmpty)
        try FileManager.default.removeItem(at: destination)
        let messages = try store.restoreArchive(fixture, into: []).first?.messages
        let message = try XCTUnwrap(messages?.first)
        XCTAssertEqual(message.createdAt, Date(timeIntervalSince1970: 2))
        let picture = try XCTUnwrap(message.pictureFile.flatMap(store.pictureURL(named:)))
        XCTAssertEqual(try Data(contentsOf: picture), Data([1, 2, 3]))
        XCTAssertTrue(try store.restoreArchive(fixture, into: store.loadConversations()).isEmpty)
    }

    func testRecommendationLabelIdentifiesSingleBestFirstDownload() {
        for ram in [4, 6, 8, 12] {
            let labels = MobileCatalog.all.compactMap { MobileCatalog.recommendationLabel(for: $0.id, ramGB: ram) }
            XCTAssertEqual(labels.filter { $0 == "Best first download" }.count, 1, "Expected one primary starter for \(ram) GB")
        }
        XCTAssertEqual(MobileCatalog.recommendationLabel(for: "qwen3.5-2b", ramGB: 8), "Best first download")
        XCTAssertEqual(MobileCatalog.recommendationLabel(for: "qwen3.5-4b", ramGB: 8), "Deep reasoning")
        XCTAssertNil(MobileCatalog.recommendationLabel(for: "qwen3.5-0.8b", ramGB: 8))
        XCTAssertEqual(MobileCatalog.recommendationLabel(for: "qwen3.5-0.8b", ramGB: 6), "Smallest & fastest")
        XCTAssertEqual(MobileCatalog.recommendationLabel(for: "qwen3.5-0.8b", ramGB: 4), "Best first download")
    }
}
