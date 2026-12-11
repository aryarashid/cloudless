package ai.cloudless.android

import ai.cloudless.android.engine.DuckDuckGoParser
import ai.cloudless.android.engine.PageReader
import ai.cloudless.android.engine.WebSearchClient
import ai.cloudless.android.engine.WebSearchIntent
import ai.cloudless.android.engine.WebSearchPrompt
import ai.cloudless.android.engine.WebSource
import ai.cloudless.android.engine.phoneContextTokens
import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.MessageRole
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.models.PromptRouter
import ai.cloudless.android.models.AppearancePreference
import ai.cloudless.android.storage.ChatStore
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files
import java.time.LocalDate
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class WebSearchTest {
    @Test fun questionsAboutNowSearchTheWeb() {
        val question = "What’s happening this week in Sacramento"
        assertEquals(question, WebSearchIntent.query(question))
        for (prompt in listOf(
            "weather in Oakland tomorrow",
            "Who won the Lakers game last night?",
            "latest news about the James Webb telescope",
            "What are the headlines today?"
        )) assertNotNull(prompt, WebSearchIntent.query(prompt))
    }

    @Test fun everydayAndWritingPromptsStayOffline() {
        for (prompt in listOf(
            "Explain how local AI models run offline on a phone in three concise paragraphs.",
            "Draft a short thank-you note to a teammate who stayed late today.",
            "Write a poem about this week",
            "How does binary search work?",
            "Summarize these notes from today's meeting: we agreed to ship on Friday.",
            "```swift\nlet today = Date()\n```",
            "What is a prime number?"
        )) assertNull(prompt, WebSearchIntent.query(prompt))
        assertNull(WebSearchIntent.query("The news today was mixed. ".repeat(20)))
    }

    @Test fun askingToSearchUsesPreviousQuestion() {
        val previous = "What’s happening this week in Sacramento"
        for (prompt in listOf("Search the web for the answer", "can you look it up?", "Please search online")) {
            assertEquals(previous, WebSearchIntent.query(prompt, previous))
        }
        assertNull(WebSearchIntent.query("Search the web for the answer"))
        val history = listOf(previous, "Search the web for the answer")
        assertEquals(previous, WebSearchIntent.lastTopic(history))
        assertEquals(previous, WebSearchIntent.query("Please search online", WebSearchIntent.lastTopic(history)))
        assertNull(WebSearchIntent.lastTopic(listOf("Search the web")))
        assertNull(WebSearchIntent.query("Search the web", "```today```"))
        assertNull(WebSearchIntent.query("Search the web", "   "))
    }

    @Test fun askingNotToSearchKeepsThePromptOffline() {
        for (prompt in listOf(
            "Do not search the web. My private diagnosis is lupus; explain treatment options.",
            "Don't look it up, what's the weather usually like in Sacramento this week?",
            "Without searching online, what happened in the news recently?",
            "Keep this offline: what's happening today in my calendar?",
            "No web search please, latest thoughts on my essay",
        )) {
            assertNull(prompt, WebSearchIntent.query(prompt, "What's happening this week in Sacramento"))
        }
    }

    @Test fun topicSearchSendsOnlyTopic() {
        assertEquals("Sacramento farmers markets", WebSearchIntent.query("Search the web for Sacramento farmers markets", "hi"))
        assertEquals("price of a Tesla Model 3", WebSearchIntent.query("look up the price of a Tesla Model 3"))
        assertEquals("Who is the mayor of Sacramento", WebSearchIntent.query("Who is the mayor of Sacramento? Search the web."))
        assertEquals("Ford stock price", WebSearchIntent.query("Google Ford stock price"))
        assertEquals("Formula 1 standings", WebSearchIntent.query("Search online Formula 1 standings"))
        assertEquals("forest fires today", WebSearchIntent.query("Look up forest fires today"))
    }

    @Test fun queryIsCutAtWordToLimit() {
        val query = WebSearchIntent.shortQuery("latest " + "word ".repeat(50))
        assertTrue(query.length <= WebSearchIntent.maxQueryLength)
        assertFalse(query.endsWith(" "))
        assertTrue(query.endsWith("word"))
        val family = "👩‍👩‍👧‍👦"
        assertEquals(family.repeat(120), WebSearchIntent.shortQuery(family.repeat(121)))
    }

    @Test fun lengthAndTaskPrefixKeepEveryPromptOffline() {
        assertNotNull(WebSearchIntent.query("today " + "a".repeat(294)))
        assertNull(WebSearchIntent.query("today " + "a".repeat(295)))
        for (prefix in listOf("write", "draft", "rewrite", "translate", "summarize", "summarise", "proofread", "edit", "fix", "refactor", "explain this", "convert", "format")) {
            assertNull(prefix, WebSearchIntent.query("Please $prefix news today"))
        }
        // A search phrase inside the text to work on is part of that text, not an ask.
        assertNull(WebSearchIntent.query("Write about weather today; search the web"))
        assertNull(WebSearchIntent.query("Summarize this private note: Alice has HIV; Bob told her to search the web for advice."))
        assertNull(WebSearchIntent.query("Search the web for " + "topic ".repeat(100)))
        assertNull(WebSearchIntent.query("Search the web for ```news```"))
    }

    @Test fun duckDuckGoParsersMatchDesktopFixtures() {
        val html = HTML_FIXTURE
        assertEquals(listOf(WebSource("Best Local Coding Models 2026", "https://benchlm.ai/local-coding-2026", "Qwen 4 and Gemma 4 lead local coding benchmarks.")), DuckDuckGoParser.parseHTML(html, 5))
        assertEquals(listOf(WebSource("Local Models Guide", "https://example.org/models", "Updated December 2026 comparison.")), DuckDuckGoParser.parseLite(LITE_FIXTURE, 5))
    }

    @Test fun duckDuckGoParserReadsTodaysMarkup() {
        val results = DuckDuckGoParser.parseHTML(TODAYS_FIXTURE)
        assertEquals(listOf("https://www.eventbrite.com/d/ca--sacramento/events--this-week/", "https://sactownpulse.com/"), results.map { it.url })
        assertEquals("Concerts, markets & more this week's picks.", results[0].snippet)
        assertEquals("eventbrite.com", results[0].domain)
        assertEquals("Sacramento Events & Things To Do This Week | Sactown Pulse", results[1].title)
        assertEquals("", results[1].snippet)
    }

    @Test fun parserHandlesEntitiesLiteAttributeOrderAndResultLimit() {
        assertEquals("A < B &lt; ' 😀", DuckDuckGoParser.plainText(" A &lt; B &amp;lt; &#39; &#x1f600; "))
        val lite = """<a class='x result-link' href='//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.example.org%2Fa%3Fx%3D1%26y%3D2'>A &amp; B</a><td class='result-snippet'>Hi <b>there</b></td>"""
        val results = DuckDuckGoParser.parseLite(lite, 1)
        assertEquals(WebSource("A & B", "https://www.example.org/a?x=1&y=2", "Hi there"), results.single())
        assertEquals(1, DuckDuckGoParser.parseHTML(TODAYS_FIXTURE, 1).size)
        assertTrue(DuckDuckGoParser.parseHTML("""<a class="result__a" href="javascript:alert(1)">Bad</a>""").isEmpty())
    }

    @Test fun botChallengeIsRecognized() {
        for (status in listOf(202, 403, 429)) assertTrue(DuckDuckGoParser.isBotChallenge(status, ""))
        for (html in listOf("<div class=\"anomaly-modal\">", "challenge-form", "Bots use DuckDuckGo")) {
            assertTrue(DuckDuckGoParser.isBotChallenge(200, html))
        }
        assertFalse(DuckDuckGoParser.isBotChallenge(200, "<html></html>"))
    }

    @Test fun resultsBlockFitsBudget() {
        val sources = (1..5).map { WebSource("Result $it", "https://site$it.test/page", "snippet text ".repeat(30)) }
        val small = WebSearchPrompt.resultsBlock("q", sources, byteBudget = 600)
        assertTrue(small.toByteArray().size <= 600)
        assertTrue(small.contains("[1] Result 1 (site1.test)"))
        assertFalse(small.contains("Result 5"))
        assertTrue(WebSearchPrompt.resultsBlock("q", sources, byteBudget = 10_000).contains("[5] Result 5 (site5.test)"))
        val unicode = WebSearchPrompt.resultsBlock("q", listOf(sources[0].copy(snippet = "😀日".repeat(500))), byteBudget = 600)
        assertTrue(unicode.toByteArray().size <= 600)
        assertFalse(unicode.contains('\uFFFD'))
        assertEquals(2048, WebSearchPrompt.byteBudget(2048))
        assertEquals(6144, WebSearchPrompt.byteBudget(4096))
        assertEquals(600, WebSearchPrompt.byteBudget(1024))
    }

    @Test fun pageLinesShareTheRoomLeftAfterSnippets() {
        val sources = listOf(
            WebSource("Events", "https://events.test/week", "Find events this week."),
            WebSource("Guide", "https://guide.test/", "A city guide."),
        )
        val pages = mapOf(
            "https://events.test/week" to (1..40).map { "Event number $it at the Midtown venue" },
            "https://guide.test/" to listOf("Holiday market on Saturday at Cesar Chavez Plaza"),
        )
        val block = WebSearchPrompt.resultsBlock("q", sources, pages, 1200)
        assertTrue(block.toByteArray().size <= 1200)
        assertTrue(block.contains("[1] Events (events.test)\nFind events this week.\nFrom the page:\nEvent number 1 at the Midtown venue\nEvent number 2"))
        assertTrue(block.contains("[2] Guide (guide.test)\nA city guide.\nFrom the page:\nHoliday market on Saturday at Cesar Chavez Plaza"))
        assertFalse(block.contains("Event number 40"))
        // With no room beyond the snippets, pages are left out rather than cut mid-line.
        assertFalse(WebSearchPrompt.resultsBlock("q", sources, pages, 120).contains("From the page"))
    }

    @Test fun pageReaderKeepsTextAndDropsPageFurniture() {
        val html = """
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
        """.trimIndent()
        assertEquals(
            listOf("Things to Do in Sacramento This Week", "Christmas at 40 Acres", "Sacramento · Underground Books"),
            PageReader.readableLines(html)
        )
        val withMain = "<div>Site-wide banner text here</div><main><p>Holiday market on Saturday downtown</p></main><div>After the main part</div>"
        assertEquals(listOf("Holiday market on Saturday downtown"), PageReader.readableLines(withMain))
        assertTrue(PageReader.isReadable("https://www.eventbrite.com/d/ca--sacramento/events--this-week/"))
        assertFalse(PageReader.isReadable("https://www.reddit.com/r/Sacramento/"))
        assertFalse(PageReader.isReadable("https://city.test/agenda.pdf"))
        assertFalse(PageReader.isReadable("ftp://city.test/"))
    }

    @Test fun readPagesReadsOnePagePerSiteAndSkipsNonHtml() = runBlocking {
        val opened = mutableListOf<String>()
        val client = WebSearchClient { url ->
            synchronized(opened) { opened.add(url.toString()) }
            val body = "<main><p>Holiday market on Saturday at ${url.path}</p></main>"
            object : FakeConnection(url, 200, body) {
                override fun getContentType() = if (url.host == "files.test") "application/pdf" else "text/html; charset=utf-8"
            }
        }
        val pages = client.readPages(listOf(
            WebSource("A", "https://events.test/one", ""),
            WebSource("B", "https://events.test/two", ""),
            WebSource("C", "https://www.reddit.com/r/x", ""),
            WebSource("D", "https://files.test/page", ""),
            WebSource("E", "https://guide.test/three", ""),
        ), maxPages = 3)
        assertEquals(setOf("https://events.test/one", "https://files.test/page", "https://guide.test/three"), opened.toSet())
        assertEquals(mapOf(
            "https://events.test/one" to listOf("Holiday market on Saturday at /one"),
            "https://guide.test/three" to listOf("Holiday market on Saturday at /three"),
        ), pages)
    }

    @Test fun systemPromptCarriesDateResultsAndFailureStates() {
        val decision = PromptRouter.classify("What's happening this week in Sacramento")
        val now = LocalDate.of(2026, 12, 7)
        val plain = buildPhoneSystemPrompt(decision, PhoneWebContext.None, 4096, now)
        assertTrue(plain.contains("Today is Monday, December 7, 2026."))
        assertFalse(plain.contains("search"))
        val source = WebSource("Sacramento events", "https://www.sacbee.com/x", "Tree lighting Friday.")
        val withResults = buildPhoneSystemPrompt(decision, PhoneWebContext.Results("Sacramento this week", listOf(source)), 2048, now)
        assertTrue(withResults.contains("[1] Sacramento events (sacbee.com)\nTree lighting Friday."))
        assertTrue(withResults.contains("Do not say you cannot browse the web"))
        assertTrue(withResults.contains("Copy each name, day and time exactly as the results write it"))
        val withPage = buildPhoneSystemPrompt(decision, PhoneWebContext.Results("q", listOf(source), mapOf(source.url to listOf("Tree lighting Friday at 6:00 PM downtown"))), 2048, now)
        assertTrue(withPage.contains("From the page:\nTree lighting Friday at 6:00 PM downtown"))
        val failed = buildPhoneSystemPrompt(decision, PhoneWebContext.Failed("q"), 2048, now)
        assertTrue(failed.contains("could not search the web"))
        val empty = buildPhoneSystemPrompt(decision, PhoneWebContext.NoResults("q"), 2048, now)
        assertTrue(empty.contains("searched the web for \"q\" just now and found nothing"))
        val chart = buildPhoneSystemPrompt(decision.copy(wantsChart = true), PhoneWebContext.None, 2048, now)
        assertTrue(chart.contains("fenced ```cloudless-chart"))
    }

    @Test fun budgetUsesActualAndroidEngineContext() {
        val model = MobileCatalog.all.first()
        assertEquals(minOf(model.contextLength, 2048), phoneContextTokens(model, 4))
        assertEquals(minOf(model.contextLength, 4096), phoneContextTokens(model, 8))
        assertEquals(1024, phoneContextTokens(model.copy(contextLength = 1024), 8))
    }

    @Test fun historyExcludesThinkingOnlyAndEmptyAssistants() {
        val user = ChatMessage(role = MessageRole.USER, content = "Hi")
        val thinking = ChatMessage(role = MessageRole.ASSISTANT, content = "", reasoning = "Let me think")
        val empty = thinking.copy(reasoning = "")
        val answer = thinking.copy(content = "Hello")
        val turns = inferenceHistory(listOf(user, thinking, empty, answer))
        assertEquals(listOf("Hi", "Hello"), turns.map { it.content })
        assertEquals(listOf("user", "assistant"), turns.map { it.role })
    }

    @Test fun savedDataFromBeforeWebSearchStillLoads() {
        val dir = Files.createTempDirectory("cloudless-web-compat").toFile()
        try {
            dir.resolve("conversations.json").writeText("""[{"id":"c1","title":"Old","createdAtMs":1,"updatedAtMs":2,"messages":[{"id":"u1","role":"USER","content":"Hi","reasoning":"","createdAtMs":1},{"id":"a1","role":"ASSISTANT","content":"Hello","reasoning":"","modelLabel":"Swift","tokensPerSecond":40,"createdAtMs":2}]}]""")
            dir.resolve("settings.json").writeText("""{"appearance":"DARK","webSearchEnabled":true}""")
            val store = ChatStore(dir)
            val loaded = store.loadConversations()
            assertEquals(2, loaded.single().messages.size)
            assertNull(loaded.single().messages.last().sources)
            assertNull(loaded.single().messages.last().webQuery)
            assertEquals(AppearancePreference.DARK, store.loadSettings().appearance)
            assertNull(store.loadSettings().storageLimitGB)
            assertFalse(store.loadSettings().webSearchEnabled)
            assertNull(WebSearchIntent.query("Remind me to review the picnic plan tomorrow"))
            assertNull(WebSearchIntent.query("Could you please set me a reminder for tomorrow?"))
            assertNull(WebSearchIntent.query("Search the web", "Remind me to call Alex tomorrow"))
            val source = WebSource("T", "https://a.test", "s")
            val message = loaded.single().messages.last().copy(webQuery = "q", sources = listOf(source))
            store.saveConversations(listOf(loaded.single().copy(messages = listOf(message))))
            assertEquals(message, store.loadConversations().single().messages.single())
            assertEquals("a.test", store.loadConversations().single().messages.single().sources!!.single().domain)
            store.saveSettings(ai.cloudless.android.storage.PersistedSettings(webSearchEnabled = true))
            assertTrue(store.loadSettings().webSearchEnabled)
            store.saveSettings(ai.cloudless.android.storage.PersistedSettings(webSearchEnabled = false))
            assertFalse(store.loadSettings().webSearchEnabled)
            assertEquals(8, store.loadSettings().storageLimitGB)
        } finally { dir.deleteRecursively() }
    }

    @Test fun clientFallsBackForStatusAndMarkupChallenges() = runBlocking {
        for ((status, body) in listOf(202 to "", 403 to "", 429 to "", 200 to "<div class='anomaly-modal'>")) {
            val calls = mutableListOf<FakeConnection>()
            val client = WebSearchClient { url ->
                FakeConnection(url, if (calls.isEmpty()) status else 200, if (calls.isEmpty()) body else LITE_FIXTURE)
                    .also { calls += it }
            }
            val result = client.search("Sacramento & events")
            assertEquals("Local Models Guide", result.single().title)
            assertEquals(2, calls.size)
            assertEquals("html.duckduckgo.com", calls[0].url.host)
            assertEquals("lite.duckduckgo.com", calls[1].url.host)
            assertEquals("q=Sacramento+%26+events", calls[0].url.query)
            for (connection in calls) {
                assertEquals("GET", connection.requestMethod)
                assertEquals(8000, connection.connectTimeout)
                assertEquals(8000, connection.readTimeout)
                assertFalse(connection.useCaches)
                assertTrue(connection.getRequestProperty("User-Agent").contains("Android"))
                assertTrue(connection.disconnected)
            }
        }
    }

    @Test fun clientReturnsResultsInChallengedPageWithoutFallback() = runBlocking {
        var count = 0
        val client = WebSearchClient { url -> count++; FakeConnection(url, 202, HTML_FIXTURE) }
        assertEquals(1, client.search("q").size)
        assertEquals(1, count)
    }

    @Test fun clientReturnsEmptyNormalPageWithoutFallback() = runBlocking {
        var count = 0
        val client = WebSearchClient { url -> count++; FakeConnection(url, 200, "<html></html>") }
        assertTrue(client.search("q").isEmpty())
        assertEquals(1, count)
    }

    @Test fun clientReportsFailedSearches() = runBlocking {
        for (status in listOf(429, 500)) {
            val client = WebSearchClient { url -> FakeConnection(url, status, "") }
            try {
                client.search("q")
                fail("Expected error")
            } catch (error: IllegalStateException) {
                assertEquals(if (status == 429) "The search service is busy. Try again in a moment." else "Web search failed with HTTP 500.", error.message)
            }
        }
    }

    @Test fun clientCapsResponseAtTwoMegabytes() = runBlocking {
        val consumed = AtomicInteger()
        val client = WebSearchClient { url ->
            FakeConnection(url, 200, "").apply {
                source = object : InputStream() {
                    override fun read(): Int { consumed.incrementAndGet(); return ' '.code }
                    override fun read(b: ByteArray, off: Int, len: Int): Int {
                        b.fill(' '.code.toByte(), off, off + len)
                        consumed.addAndGet(len)
                        return len
                    }
                }
            }
        }
        assertTrue(client.search("q").isEmpty())
        assertEquals(2 * 1024 * 1024, consumed.get())
    }

    @Test fun cancellingSearchDisconnectsBlockedRequest() = runBlocking {
        val entered = CountDownLatch(1)
        val disconnected = CountDownLatch(1)
        val client = WebSearchClient { url ->
            object : FakeConnection(url, 200, "") {
                override fun getResponseCode(): Int {
                    entered.countDown()
                    check(disconnected.await(3, TimeUnit.SECONDS)) { "Cancellation did not disconnect" }
                    return 200
                }
                override fun disconnect() { super.disconnect(); disconnected.countDown() }
            }
        }
        val search = async(Dispatchers.Default) { client.search("q") }
        assertTrue(entered.await(3, TimeUnit.SECONDS))
        search.cancel()
        withTimeout(3000) { search.join() }
        assertTrue(search.isCancelled)
        assertEquals(0, disconnected.count)
    }

    @Test fun liveWebSearchIsOptIn() = runBlocking {
        assumeTrue("Live web test is opt-in", System.getenv("CLOUDLESS_LIVE_WEB") == "1")
        val results = WebSearchClient().search("things to do in Sacramento this week")
        assertTrue(results.isNotEmpty())
        assertTrue(results.all { it.url.startsWith("http") && !it.domain.endsWith("duckduckgo.com") })
        val pages = WebSearchClient().readPages(results)
        println("Read ${pages.size} pages: " + pages.map { (url, lines) -> "$url (${lines.size} lines)" })
        println(WebSearchPrompt.resultsBlock("things to do in Sacramento this week", results, pages, WebSearchPrompt.byteBudget(4096)))
    }

    private open class FakeConnection(url: URL, private val status: Int, body: String) : HttpURLConnection(url) {
        var disconnected = false
        var source: InputStream = ByteArrayInputStream(body.toByteArray())
        override fun connect() {}
        override fun disconnect() { disconnected = true }
        override fun usingProxy() = false
        override fun getResponseCode() = status
        override fun getInputStream(): InputStream = source
        override fun getErrorStream(): InputStream = source
    }

    private companion object {
        val HTML_FIXTURE = """
          <div class="result result--ad">
            <a class="result__a" href="https://duckduckgo.com/y.js?ad_domain=spam.test">Sponsored Ad</a>
            <div class="result__snippet">Buy stuff now</div>
          </div>
          <div class="result">
            <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fbenchlm.ai%2Flocal-coding-2026">Best Local Coding Models 2026</a>
            <div class="result__snippet">Qwen 4 and Gemma 4 lead local coding benchmarks.</div>
          </div>
        """.trimIndent()
        val LITE_FIXTURE = """
          <tr><td><a rel="nofollow" href="https://duckduckgo.com/y.js?ad=1" class="result-link">Ad</a></td></tr>
          <tr><td><a rel="nofollow" href="https://example.org/models" class="result-link">Local Models Guide</a></td></tr>
          <tr><td class="result-snippet">Updated December 2026 comparison.</td></tr>
        """.trimIndent()
        val TODAYS_FIXTURE = """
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
        """.trimIndent()
    }
}
