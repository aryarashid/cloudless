package ai.cloudless.android

import ai.cloudless.android.engine.withCancellableClose
import ai.cloudless.android.engine.InferenceTurn
import ai.cloudless.android.engine.clipInferenceTurns
import ai.cloudless.android.engine.inferenceHttpErrorMessage
import ai.cloudless.android.engine.readInferenceErrorBody
import ai.cloudless.android.engine.streamDeltaText
import ai.cloudless.android.engine.streamErrorMessage
import ai.cloudless.android.models.AppearancePreference
import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.CloudlessChartMetric
import ai.cloudless.android.models.CloudlessChartParser
import ai.cloudless.android.models.CloudlessChartSeries
import ai.cloudless.android.models.Conversation
import ai.cloudless.android.models.MessageRole
import ai.cloudless.android.models.MessageSegment
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.models.ModelRole
import ai.cloudless.android.models.PromptRouter
import ai.cloudless.android.models.ThinkParser
import ai.cloudless.android.storage.ChatStore
import ai.cloudless.android.ui.DaylightPalette
import ai.cloudless.android.ui.LegendEntry
import ai.cloudless.android.ui.PAST_MESSAGE_END
import ai.cloudless.android.ui.TwilightPalette
import ai.cloudless.android.ui.axisLabelStarts
import ai.cloudless.android.ui.axisLabelStep
import ai.cloudless.android.ui.chartLegendEntries
import ai.cloudless.android.ui.ReplyActions
import ai.cloudless.android.ui.TimelineScroll
import ai.cloudless.android.ui.replyActions
import ai.cloudless.android.ui.timelineScrollFor
import ai.cloudless.android.ui.usesDarkAppearance
import androidx.compose.ui.graphics.Color
import ai.cloudless.android.ui.computeDonutSlices
import ai.cloudless.android.ui.lastMessageScrollOffset
import ai.cloudless.android.ui.offersTryAgain
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.nio.file.Files
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.pow

class CloudlessAndroidTest {
    @Test
    fun emptyAssistantCleanupPreservesUserAndPartialReplies() {
        val user = ChatMessage(role = MessageRole.USER, content = "Hello")
        val empty = ChatMessage(role = MessageRole.ASSISTANT, content = "")
        assertEquals(listOf(user), dropEmptyAssistantMessage(listOf(user, empty), empty.id))
        assertEquals(listOf(user), dropEmptyAssistantMessage(listOf(user), user.id))
        for (partial in listOf(empty.copy(content = "Hi"), empty.copy(reasoning = "Thinking"))) {
            assertEquals(listOf(user, partial), dropEmptyAssistantMessage(listOf(user, partial), partial.id))
        }
    }

    @Test
    fun chatStoreRemovesStalePartialDownloadsOnStartup() {
        val dir = Files.createTempDirectory("cloudless-stale-test").toFile()
        try {
            val models = File(dir, "models").apply { mkdirs() }
            val stale = File(models, ".x.part").apply { writeText("partial") }
            val installed = File(models, "model.gguf").apply { writeText("installed") }
            ChatStore(dir)
            assertFalse(stale.exists())
            assertTrue(installed.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun inferenceHistoryDropsOldestTurnsAndKeepsSystemAndFinalUser() {
        val system = InferenceTurn("system", "Instructions")
        val oldest = InferenceTurn("user", "a".repeat(2000))
        val reply = InferenceTurn("assistant", "b".repeat(1000))
        val recent = InferenceTurn("user", "c".repeat(100))
        val latest = InferenceTurn("user", "Latest question")
        // The reply left at the front is dropped, and the two questions are sent as one turn.
        val joined = InferenceTurn("user", recent.content + "\n\n" + latest.content)
        assertEquals(listOf(system, joined), clipInferenceTurns(listOf(system, oldest, reply, recent, latest), 2048))
        assertEquals(listOf(system, latest), clipInferenceTurns(listOf(system, oldest, reply, latest), 1025))
        val fits = listOf(system, oldest.copy(content = "Hi"), reply.copy(content = "Hello"), latest)
        assertEquals(fits, clipInferenceTurns(fits, 2048))
        // Chinese, Japanese and Korean text takes about a token per character, so it is measured in bytes.
        val denseQuestion = InferenceTurn("user", "日".repeat(4000))
        val denseReply = InferenceTurn("assistant", "本".repeat(4000))
        assertEquals(listOf(system, latest), clipInferenceTurns(listOf(system, denseQuestion, denseReply, latest), 4096))
        val shortDense = listOf(system, denseQuestion.copy(content = "日".repeat(1500)), denseReply.copy(content = "本".repeat(1500)), latest)
        assertEquals(shortDense, clipInferenceTurns(shortDense, 4096))
    }

    @Test
    fun inferenceHistoryAlwaysAlternatesAfterTheInstructions() {
        val turns = listOf(
            InferenceTurn("assistant", "Left over"),
            InferenceTurn("user", "First"),
            InferenceTurn("user", "Second"),
            InferenceTurn("assistant", "Answer"),
            InferenceTurn("user", "Third"),
        )
        assertEquals(
            listOf(InferenceTurn("user", "First\n\nSecond"), InferenceTurn("assistant", "Answer"), InferenceTurn("user", "Third")),
            clipInferenceTurns(turns, 4096),
        )
    }

    @Test
    fun inferenceHttpErrorsSayWhatWentWrong() {
        val tooLong = """{"error":{"code":400,"type":"exceed_context_size_error","message":"request (5210 tokens) exceeds the available context size (4096 tokens), try increasing it"}}"""
        val tooLongCopy = "This message is too long for the model on this phone. Shorten it or start a new chat."
        assertEquals(tooLongCopy, inferenceHttpErrorMessage(400, tooLong))
        // Older server builds send the same sentence without the type.
        assertEquals(tooLongCopy, inferenceHttpErrorMessage(400, """{"error":{"code":400,"message":"the request exceeds the available context size, try increasing it"}}"""))
        assertEquals("Invalid grammar.", inferenceHttpErrorMessage(400, """{"error":{"code":400,"type":"invalid_request_error","message":" Invalid grammar. "}}"""))
        for (unreadable in listOf("", "<html>Bad gateway</html>", """{"error":"boom"}""", """{"error":{"message":""}}""")) {
            assertEquals("Local inference server returned HTTP 502.", inferenceHttpErrorMessage(502, unreadable))
        }
    }

    @Test
    fun inferenceErrorsWithANullReasonShowTheFallbackText() {
        // The stand-in reads a null the way a phone does, where the reason would show as the word null.
        val unstated = AndroidLikeJson("""{"error":{"code":500,"type":null,"message":null}}""").optJSONObject("error")!!
        assertEquals("Local inference server returned HTTP 500.", inferenceHttpErrorMessage(500, unstated))
        assertEquals("Local inference reported an error.", streamErrorMessage(unstated))
        assertEquals("Local inference reported an error.", streamErrorMessage(AndroidLikeJson("{}")))
        // An empty reason, or one of only spaces, would leave the error bar hidden.
        for (blank in listOf("""{"error":{"message":""}}""", """{"error":{"message":"   "}}""")) {
            assertEquals(blank, "Local inference reported an error.", streamErrorMessage(AndroidLikeJson(blank).optJSONObject("error")!!))
        }
        // A stated reason is still shown.
        val stated = AndroidLikeJson("""{"error":{"code":400,"type":"invalid_request_error","message":"Invalid grammar."}}""").optJSONObject("error")!!
        assertEquals("Invalid grammar.", inferenceHttpErrorMessage(400, stated))
        assertEquals("Invalid grammar.", streamErrorMessage(stated))
    }

    @Test
    fun replyTextSkipsTheNullThatOpensEveryStream() {
        // The stand-in reads a null the way a phone does.
        assertEquals("null", AndroidLikeJson("""{"content":null}""").optString("content", ""))

        assertEquals("" to "", streamDeltaText(AndroidLikeJson("""{"role":"assistant","content":null}""")))
        assertEquals("Tides" to "", streamDeltaText(AndroidLikeJson("""{"content":"Tides"}""")))
        assertEquals("" to "Thinking", streamDeltaText(AndroidLikeJson("""{"content":null,"reasoning_content":"Thinking"}""")))
        // Some server builds call the thinking text "reasoning".
        assertEquals("" to "Thinking", streamDeltaText(AndroidLikeJson("""{"reasoning_content":null,"reasoning":"Thinking"}""")))
        assertEquals("" to "", streamDeltaText(AndroidLikeJson("{}")))
        // A reply that really is the word null is kept.
        assertEquals("null" to "", streamDeltaText(AndroidLikeJson("""{"content":"null"}""")))
    }

    @Test
    fun inferenceErrorBodyIsReadWithinItsLengthAndACap() {
        val json = """{"error":{"message":"日本"}}"""
        val bytes = json.toByteArray(Charsets.UTF_8)
        // A stated length is honoured, so a connection that stays open cannot stall the read.
        assertEquals(json, readInferenceErrorBody((bytes + "next response".toByteArray()).inputStream(), chunked = false, contentLength = bytes.size))
        assertEquals(json, readInferenceErrorBody(bytes.inputStream(), chunked = false, contentLength = null))
        assertEquals("", readInferenceErrorBody(bytes.inputStream(), chunked = false, contentLength = 0))
        val first = bytes.copyOfRange(0, 10)
        val rest = bytes.copyOfRange(10, bytes.size)
        val chunkedBody = "${first.size.toString(16)}\r\n".toByteArray() + first + "\r\n".toByteArray() +
            "${rest.size.toString(16)}\r\n".toByteArray() + rest + "\r\n0\r\n\r\n".toByteArray()
        assertEquals(json, readInferenceErrorBody(chunkedBody.inputStream(), chunked = true, contentLength = null))
        val huge = ByteArray(100_000) { 'x'.code.toByte() }
        assertEquals(8 * 1024, readInferenceErrorBody(huge.inputStream(), chunked = false, contentLength = huge.size).length)
        assertEquals(8 * 1024, readInferenceErrorBody(huge.inputStream(), chunked = false, contentLength = null).length)
    }

    @Test
    fun ramRoundsUpReservedMemory() {
        assertEquals(8, ramGbFromBytes(7_800_000_000L))
        assertEquals(8, ramGbFromBytes(8L * 1_073_741_824L))
    }

    @Test
    fun catalogSizeUsesBinaryUnitsAndFixedLocale() {
        val previous = Locale.getDefault()
        try {
            Locale.setDefault(Locale.FRANCE)
            assertEquals("2.55 GB", MobileCatalog.model("qwen3.5-4b")!!.formattedSize)
        } finally {
            Locale.setDefault(previous)
        }
    }

    @Test
    fun statusCaptionUsesSingularAndPluralSentences() {
        assertEquals("1 local model ready. Everything stays on this device.", CloudlessUiState(installedModelIds = setOf("qwen3.5-2b")).statusCaption)
        assertEquals("2 local models ready. Everything stays on this device.", CloudlessUiState(installedModelIds = setOf("qwen3.5-2b", "qwen3.5-4b")).statusCaption)
    }

    @Test
    fun catalogPinsAndDigestsAreValid() {
        assertTrue(MobileCatalog.all.size >= 4)
        for (m in MobileCatalog.all) {
            assertEquals("40-char revision for ${m.id}", 40, m.hfRevision.length)
            assertEquals("64-char sha256 for ${m.id}", 64, m.sha256.length)
            assertTrue(m.downloadUrl.contains(m.hfRevision))
            assertTrue(m.sizeBytes > 100_000_000L)
        }
    }

    @Test
    fun hardwareRecommendationsScaleWithRam() {
        assertEquals(listOf("qwen3.5-0.8b"), MobileCatalog.recommendedModelIds(4))
        assertEquals(listOf("qwen3.5-0.8b", "qwen3.5-2b"), MobileCatalog.recommendedModelIds(6))
        assertEquals(listOf("qwen3.5-2b", "qwen3.5-4b"), MobileCatalog.recommendedModelIds(8))
    }

    @Test
    fun promptRouterClassifiesQuickReasoningAndCharts() {
        assertEquals(ModelRole.FAST, PromptRouter.classify("What is the capital of Japan?").role)
        assertEquals(ModelRole.SMART, PromptRouter.classify("Compute 17 * 23 step by step").role)
        assertTrue(PromptRouter.classify("Plot quarterly solar output as a line chart").wantsChart)
        assertFalse(PromptRouter.classify("Write a thank-you note to Alex for making the chart.").wantsChart)
        assertFalse(PromptRouter.classify("What is a pie chart?").wantsChart)
    }

    @Test
    fun promptRouterMatchesHintsAsWholeWords() {
        // "graph" inside paragraph or biography, "rust" inside trust and "prove" inside improve are not hints.
        for (quick in listOf("Shorten this paragraph", "Who wrote the biography of Steve Jobs?", "Do you trust me?", "How do I improve my sleep?", "Proofread this")) {
            val decision = PromptRouter.classify(quick)
            assertFalse(quick, decision.wantsChart)
            assertEquals(quick, ModelRole.FAST, decision.role)
        }
        val explainStarter = PromptRouter.classify("Explain how cryptographic SHA-256 verification protects downloaded model weights in three concise paragraphs.")
        assertFalse(explainStarter.wantsChart)
        assertEquals(ModelRole.BALANCED, explainStarter.role)

        // Real chart and reasoning requests route as before, including plurals and "C++".
        val chartStarter = "Plot these quarterly figures as a cloudless-chart line chart with a short title and one-line takeaway: Solar (GW): Q1 82, Q2 104, Q3 118, Q4 146; Wind (GW): Q1 24, Q2 29, Q3 31, Q4 38."
        for (chart in listOf(chartStarter, "Draw a graph of monthly rainfall", "Show two charts of sales by region", "Give me the KPIs for Q4")) {
            assertTrue(chart, PromptRouter.classify(chart).wantsChart)
        }
        for (deep in listOf("Prove that the square root of 2 is irrational", "Write a Rust function", "Is C++ faster than Java?", "Think it through step by step", "Why does this give two errors?")) {
            assertEquals(deep, ModelRole.SMART, PromptRouter.classify(deep).role)
        }
    }

    @Test
    fun promptRouterMatchesHintsWithEndingsNumbersAndOtherScripts() {
        // The same inputs as the iPhone test, so both phones route them alike.
        // A hint keeps working with a common ending, a digit after it, or text in another script beside it.
        for (chart in listOf("Try plotting rainfall by month", "Sales plotted by region", "Graphing my runs this year", "Charting the budget", "把销售额画成chart图")) {
            assertTrue(chart, PromptRouter.classify(chart).wantsChart)
        }
        for (deep in listOf(
            "Help with debugging this", "Still fixing the login", "Two small fixes needed", "It was fixed, then broke",
            "Refactoring the cart", "A SwiftUI list question", "MySQL or PostgreSQL?", "Why is SQLite slow?",
            "Is python3 installed?", "这个bug怎么修", "Two regexes for dates", "We compared both"
        )) {
            assertEquals(deep, ModelRole.SMART, PromptRouter.classify(deep).role)
        }
        // A hint inside a longer word still does not count.
        for (quick in listOf("Is it a matplotlib thing?", "What is GraphQL?", "Draw me a flowchart", "A prefix question", "Fear and terror")) {
            assertEquals(quick, ModelRole.FAST, PromptRouter.classify(quick).role)
        }
    }

    @Test
    fun promptRouterReadsAnAccentedLetterAsPartOfTheWord() {
        // The same inputs as the iPhone test, so both phones route them alike.
        // "Bugün" is Turkish for "today" and "fixé" is French for "set". Neither holds a hint.
        for (quick in listOf(
            "Bugün hava nasıl?", "Bugünkü maç saat kaçta?", "Le prix est fixé", "Mon vélo est fixé au mur",
            "Les préfixes en français", "Ora fixă a întâlnirii", "Was ist ein Präfix?",
            // An accent typed as its own mark reads the same as the single letter. The marks are written as
            // escapes, so an editor that joins letter and mark on saving cannot change what is tested.
            "fixe\u0301 le prix", "Les pre\u0301fixes en franc\u0327ais", "Was ist ein Pra\u0308fix?"
        )) {
            val decision = PromptRouter.classify(quick)
            assertEquals(quick, ModelRole.FAST, decision.role)
            assertFalse(quick, decision.enableThinking)
            assertFalse(quick, decision.wantsChart)
        }
        for (noChart in listOf(
            "Kolik stojí oprava plotů?", "Nous avons vu les télégraphes", "Plotësoje formularin",
            "Explique le graphène en deux phrases", "Ky është një tekst i plotë"
        )) {
            assertFalse(noChart, PromptRouter.classify(noChart).wantsChart)
        }
        // A digit or another script beside a hint still counts.
        for (deep in listOf("How do I fix this in python3?", "这个bug怎么修")) {
            assertEquals(deep, ModelRole.SMART, PromptRouter.classify(deep).role)
        }
        assertTrue(PromptRouter.classify("What is graph2vec?").wantsChart)
    }

    @Test
    fun promptRouterCountsErrorNamesAndWordsBuiltOnAHint() {
        // The same inputs as the iPhone test.
        for (deep in listOf(
            "Why do I get a TypeError here?", "What does SyntaxError: invalid syntax mean?", "Two KeyErrors in a row",
            "Why does the debugger skip my breakpoint?", "How do I test a RegExp in JavaScript?",
            "Is NoSQL faster for this?", "Review my bugfix", "My code is buggy", "Two KeyErrors in the log",
            // An error name typed without its capitals is still an error name.
            "why do i get a typeerror here?"
        )) {
            val decision = PromptRouter.classify(deep)
            assertEquals(deep, ModelRole.SMART, decision.role)
            assertTrue(deep, decision.enableThinking)
        }
        // "terror" is a word of its own, in any case.
        for (quick in listOf("The terror of the seas", "Fear and Terror", "TERROR ALERT")) {
            val decision = PromptRouter.classify(quick)
            assertEquals(quick, ModelRole.FAST, decision.role)
            assertFalse(quick, decision.enableThinking)
        }
        // The one-word spelling gets the chart, as "scatter plot" does.
        for (chart in listOf("Make a scatterplot of height vs weight", "Draw a boxplot of these scores")) {
            assertTrue(chart, PromptRouter.classify(chart).wantsChart)
        }
    }

    /** The four routes by the names the rule shared with iPhone uses. */
    private fun routeOf(prompt: String): String {
        val decision = PromptRouter.classify(prompt)
        return when {
            decision.role == ModelRole.SMART && decision.enableThinking && !decision.wantsChart -> "deep"
            decision.role == ModelRole.FAST && !decision.enableThinking && !decision.wantsChart -> "fast"
            decision.role == ModelRole.BALANCED && !decision.enableThinking && decision.wantsChart -> "chart"
            decision.role == ModelRole.BALANCED && !decision.enableThinking && !decision.wantsChart -> "balanced"
            else -> "${decision.role} thinking=${decision.enableThinking} chart=${decision.wantsChart}"
        }
    }

    /** Checks every prompt and names all the wrong ones, with characters outside ASCII spelled as escapes. */
    private fun assertRoute(expected: String, vararg prompts: String) {
        val wrong = prompts.filter { routeOf(it) != expected }.map { prompt ->
            val shown = prompt.map { if (it in ' '..'~') it.toString() else "\\u%04X".format(it.code) }.joinToString("")
            "$shown is ${routeOf(prompt)}"
        }
        assertEquals("prompts that should be $expected", emptyList<String>(), wrong)
    }

    @Test
    fun promptRouterCountsErrorNamesInAnyCase() {
        // The same inputs as the iPhone test.
        // A capital letter before "Error", or "error" at the start of a longer name.
        assertRoute(
            "deep",
            "Why do I get an OSError here?", "What causes IOError: [Errno 2] No such file?",
            "How do I read an NSError's userInfo?", "requests raises HTTPError on a 404", "urllib gives URLError, why?",
            "OpenAI APIError 500, what now?", "SSLError: certificate verify failed", "Why is my errorMessage undefined?",
            "React ErrorBoundary not catching", "Why do I get an ImportError?", "TimeoutError after 30 seconds"
        )
        // The same names typed all in one case.
        assertRoute(
            "deep",
            "why am i getting a keyerror", "why do i get a typeerror here?", "syntaxerror: unexpected token",
            "Why is my TYPEERROR in caps?", "What does perror print?", "img onerror is not firing"
        )
        // A joiner or an emoji mark after the name does not hide where it ends.
        assertRoute("deep", "TypeError\u200C\u0647\u0627", "KeyError\uFE0F")
        // "terror" and words that only look like it are not error names.
        assertRoute(
            "fast",
            "TERROR ALERT", "Fear and Terror", "The terror of the seas", "Terrors of the deep",
            "Il terrore della notte", "Mirror, mirror on the wall"
        )
    }

    @Test
    fun promptRouterCountsMoreCodeAndChartWords() {
        // The same inputs as the iPhone test. These words hold a hint inside a longer word.
        assertRoute(
            "deep",
            "Ship a hotfix today?", "What does this FIXME mean?", "git commit --fixup, what does it do?",
            "How do I join two tables in SQLAlchemy?", "psql says role does not exist",
            "Is SwiftData ready for production?", "How do I install rustc on a Mac?", "Is this pythonic?",
            "Is it proven that P is not NP?", "Disprove this claim", "Run the static analyzer on this",
            "Is this algorithmic trading idea sound?", "Recalculate my mortgage payment"
        )
        assertRoute(
            "chart",
            "Make a barchart of my spending", "Add a subplot for each month", "Use ggplot to show the trend",
            "Draw a piechart of the budget", "Show a linechart of sales"
        )
    }

    @Test
    fun promptRouterReadsFrenchChartWordsAndToolNames() {
        // The same inputs as the iPhone test. A plain substring test read these through "graph", "plot" or a
        // hint inside the name, and the whole-word rule lost them.
        assertRoute(
            "chart",
            "Fais-moi un graphique des ventes par mois", "Trace un graphe de la fonction",
            "Dessine des graphiques pour ces chiffres", "Make a barplot of sales by region",
            "Make a lineplot of my weight"
        )
        // The accented letter is part of the word, so graphene and telegraphs are not charts.
        assertRoute("fast", "Explique le graph\u00E8ne en deux phrases", "Nous avons vu les t\u00E9l\u00E9graphes")
        assertRoute(
            "deep",
            "How do I update rustup?", "rustfmt keeps changing my code", "kotlinx.serialization is not decoding my JSON",
            "mysqli_connect(): Access denied for user", "How do I use mysqldump?", "How do I connect to MSSQL?",
            "Xdebug is not connecting to VS Code", "How do I set PYTHONPATH?", "MicroPython on an ESP32",
            "IPython or Jupyter?", "How do I use CPython?", "SwiftLint warns about line length"
        )
    }

    @Test
    fun promptRouterRoutesALongRunOfDigitsWithoutDelay() {
        // The same inputs as the iPhone test. A prompt over the length limit is deep without the sum check,
        // which took seconds on a pasted run of digits.
        val started = System.nanoTime()
        assertRoute("deep", "7".repeat(32_000))
        assertTrue("a long run of digits took over two seconds", (System.nanoTime() - started) / 1_000_000 < 2_000)
        // Under the limit a sum is still found.
        assertRoute("deep", "7".repeat(200) + " + 1")
    }

    @Test
    fun promptRouterMatchesAHintThatDropsItsLastLetterBeforeIng() {
        // The same inputs as the iPhone test. "prove" becomes "proving", not "proveing".
        assertRoute(
            "deep",
            "I am proving a lemma", "Help me with calculating my taxes", "Comparing two phone plans",
            "Analyzing my sleep data", "Deriving the formula by hand"
        )
        assertRoute("chart", "Visualizing my spending by month")
        // Still a whole word: "improving" holds "proving", and "thriving" is not a hint.
        assertRoute("fast", "Improving my sleep", "A thriving garden")
    }

    @Test
    fun promptRouterReadsArithmeticInAnyDigitsAndSpaces() {
        // The same inputs as the iPhone test.
        // A superscript or a fraction is a number, and so is a digit of any script.
        assertRoute(
            "deep",
            "Solve x\u00B2 + 3x + 2 = 0", "What is \u00BD + \u00BC?", "5\u00B2 - 3\u00B2", "10\u00B3 / 2 = ?",
            "\u0663 + \u0664", "\uFF13+\uFF14"
        )
        // A no-break space or a narrow one around the sign.
        assertRoute("deep", "3\u00A0+\u00A04", "12\u202F\u00D7\u202F3")
        // Chinese numerals are letters. The first prompt asks whether it can arrive in three to four days.
        assertRoute("fast", "\u4E09-\u56DB\u5929\u80FD\u5230\u5417", "\u4E00+\u4E00\u7B49\u4E8E\u51E0")
    }

    @Test
    fun promptRouterFindsPlainWordsBesideAJoinerOrCombiningMark() {
        // The same inputs as the iPhone test. "c++", the code fence, "write " and "email" are compared
        // unit by unit, so a joiner or a combining mark right after one does not hide it.
        assertRoute("deep", "c++\u200D", "```\u200C")
        assertRoute("balanced", "write \u200Dit")
        // "email" still blocks the chart.
        assertRoute("fast", "Plot the email\u0308 chart")
    }

    @Test
    fun promptRouterTrimsTheSameEndCharactersAsIphone() {
        // A quick question is under 85 units and the deep model starts above 420, counted after trimming.
        val a84 = "a".repeat(84)
        val a420 = "a".repeat(420)
        assertRoute("fast", a84 + "\u0085", a84 + "\u001F", "\u200B" + a84)
        assertRoute("balanced", "a".repeat(85), a420 + "\u0085", "\u001E" + a420)
        assertRoute("deep", "a".repeat(421))
    }

    @Test
    fun promptRouterMeasuresLengthInUtf16Units() {
        // 78 characters as a person counts them, 95 as both phones count them, so not a quick question.
        val thai = "วันนี้อากาศเป็นอย่างไรบ้างครับ ช่วยบอกหน่อยว่าควรพกร่มออกไปข้างนอกไหม เพราะฟ้าดูครึ้มมากเลยครับ"
        assertEquals(95, thai.length)
        val decision = PromptRouter.classify(thai)
        assertEquals(ModelRole.BALANCED, decision.role)
        assertFalse(decision.wantsChart)
    }

    @Test
    fun thinkParserExtractsReasoning() {
        val done = ThinkParser.parse("<think>17 * 23 = 391</think>The answer is 391.")
        assertEquals("17 * 23 = 391", done.reasoning)
        assertEquals("The answer is 391.", done.content)
        assertFalse(done.isThinking)

        val partial = ThinkParser.parse("<think>Working")
        assertEquals("Working", partial.reasoning)
        assertTrue(partial.isThinking)
    }

    @Test
    fun unfinishedChartOnlyShowsProgressWhileStreaming() {
        val block = "```cloudless-chart\n{"
        assertEquals(listOf(MessageSegment.ChartBuilding), CloudlessChartParser.splitSegments(block, isStreaming = true))
        assertEquals(listOf(MessageSegment.Markdown(block)), CloudlessChartParser.splitSegments(block))
    }

    @Test
    fun chartTableKeepsPrecisionAndDistinguishesMissingFromZero() {
        val raw = """{"title":"A","series":[{"name":"A","values":[1234.567,0]}]}"""
        val series = CloudlessChartParser.parseSpec(raw)!!.series.single()
        assertEquals("1234.567", series.tableValue(0))
        assertEquals("0", series.tableValue(1))
        assertEquals("–", series.tableValue(2))
        assertNull(CloudlessChartParser.parseSpec(raw.replace("1234.567", "null")))
        // Large and tiny values are written out in full, never as 1.25E7.
        val wide = CloudlessChartParser.parseSpec("""{"title":"A","series":[{"name":"A","values":[12500000,0.0005,-9800000]}]}""")!!.series.single()
        assertEquals("12500000", wide.tableValue(0))
        assertEquals("0.0005", wide.tableValue(1))
        assertEquals("-9800000", wide.tableValue(2))
    }

    @Test
    fun chartFieldsSetToNullCountAsLeftOut() {
        val raw = """{"type":null,"title":"Optional","subtitle":null,"unit":null,"takeaway":null,"labels":["Q1",null],""" +
            """"series":[{"name":null,"values":[3,5]}],"metrics":[{"label":"Revenue","value":42,"delta":null}]}"""
        val spec = CloudlessChartParser.specFromJson(AndroidLikeJson(raw))!!
        assertEquals("line", spec.type)
        assertNull(spec.subtitle)
        assertNull(spec.unit)
        assertNull(spec.takeaway)
        assertEquals(listOf("Q1", ""), spec.labels)
        assertEquals("Series 1", spec.series.single().name)
        // A number where text is expected is still shown.
        assertEquals(CloudlessChartMetric("Revenue", "42", null), spec.metrics.single())
        // The same reply read from its text gives the same chart.
        assertEquals(spec, CloudlessChartParser.parseSpec(raw))
        // A null title is no title, so there is no chart to draw.
        assertNull(CloudlessChartParser.specFromJson(AndroidLikeJson("""{"title":null,"series":[{"name":"A","values":[1]}]}""")))
    }

    @Test
    fun chartWithNoTypeIsReadFromItsContent() {
        // The same inputs as the iPhone test, so both phones read them alike.
        // Metrics and no type: a KPI card, so the values are shown.
        val metricsOnly = CloudlessChartParser.parseSpec("""{"title":"Q4","metrics":[{"label":"Revenue","value":"1.2M"}]}""")
        assertEquals("kpi", metricsOnly?.type)
        assertEquals(listOf("1.2M"), metricsOnly?.metrics?.map { it.value })
        // Nothing to draw: it stays a JSON block the person can read, not an empty chart.
        val nothing = """{"title":"Solar","x":["Q1"],"y":[82]}"""
        assertEquals(
            listOf(MessageSegment.Markdown("```json\n$nothing\n```")),
            CloudlessChartParser.splitSegments("```cloudless-chart\n$nothing\n```")
        )
        assertNull(CloudlessChartParser.parseSpec("""{"title":"Empty","series":[{"name":"A","values":[]}]}"""))
        // A stated type is kept as written.
        assertEquals("bar", CloudlessChartParser.parseSpec("""{"type":"bar","title":"T","metrics":[{"label":"A","value":1}]}""")?.type)

        // A type set to null counts as left out, read the way a phone reads it.
        assertEquals("line", CloudlessChartParser.specFromJson(AndroidLikeJson("""{"type":null,"title":"T","series":[{"name":"A","values":[1]}]}"""))?.type)
        assertEquals("kpi", CloudlessChartParser.specFromJson(AndroidLikeJson("""{"type":null,"title":"Q4","metrics":[{"label":"Revenue","value":"1.2M"}]}"""))?.type)
        assertNull(CloudlessChartParser.specFromJson(AndroidLikeJson("""{"type":null,"title":"Empty"}""")))
    }

    @Test
    fun chartParserRepairsTrailingCommas() {
        val reply = """
            Quarterly summary:

            ```cloudless-chart
            {
              "type": "line",
              "title": "Renewable Capacity",
              "labels": ["Q1", "Q2",],
              "series": [{"name": "Solar", "values": [82, 104,]}],
              "takeaway": "Steady growth."
            }
            ```

            Done.
        """.trimIndent()
        val segments = CloudlessChartParser.splitSegments(reply)
        assertEquals(3, segments.size)
        val chart = segments[1] as MessageSegment.Chart
        assertEquals("Renewable Capacity", chart.spec.title)
        assertEquals(listOf("Q1", "Q2"), chart.spec.labels)
        assertEquals(listOf(82.0, 104.0), chart.spec.series.first().values)
    }

    @Test
    fun chartParserKeepsCurlyQuotesInsideTextAndStraightensTheRest() {
        val inside = CloudlessChartParser.parseSpec("""{"type":"bar","title":"The “big three” vendors","labels":["A","B",],"series":[{"name":"It’s share","values":[1,2]}]}""")
        assertEquals("The “big three” vendors", inside?.title)
        assertEquals(listOf("A", "B"), inside?.labels)
        assertEquals("It’s share", inside?.series?.single()?.name)
        val escaped = CloudlessChartParser.parseSpec("""{"title":"Say \"hi\" “now”","series":[{"name":"A","values":[1]}]}""")
        assertEquals("Say \"hi\" “now”", escaped?.title)

        // Curly quotes standing in for the JSON quotes are still repaired, in whole or in part.
        val curly = CloudlessChartParser.parseSpec("""{“type”: “bar”, “title”: “Monthly sales”, “labels”: [“Q1”, “Q2”,], “series”: [{“name”: “A”, “values”: [1, 2]}]}""")
        assertEquals("Monthly sales", curly?.title)
        assertEquals(listOf("Q1", "Q2"), curly?.labels)
        val mixed = CloudlessChartParser.parseSpec("""{"type":"bar","title":“Sales”,"labels":[“Q1”,“Q2”],"series":[{"name":"A","values":[1,2]}]}""")
        assertEquals("Sales", mixed?.title)
        assertEquals(listOf("Q1", "Q2"), mixed?.labels)
        // A string that opens with a straight quote and closes with a curly one is repaired too.
        val mismatched = CloudlessChartParser.parseSpec("""{"title":"Sales”,"series":[{"name":"A","values":[1]}]}""")
        assertEquals("Sales", mismatched?.title)
        assertEquals(listOf(1.0), mismatched?.series?.single()?.values)

        // Numbers used as labels or as a KPI value read as text.
        val numeric = CloudlessChartParser.parseSpec("""{"type":"kpi","title":"Q4","labels":[2021,2022],"metrics":[{"label":"Revenue","value":1200,"delta":"+8%"}]}""")
        assertEquals(listOf("2021", "2022"), numeric?.labels)
        assertEquals("1200", numeric?.metrics?.single()?.value)
    }

    @Test
    fun chatStorePersistsAndSearches() {
        val dir = Files.createTempDirectory("cloudless-android-test").toFile()
        try {
            val store = ChatStore(dir)
            val conv = Conversation(
                title = "Solar planning",
                messages = listOf(ChatMessage(role = MessageRole.USER, content = "Compare lithium iron phosphate batteries"))
            )
            store.saveConversations(listOf(conv))
            val loaded = store.loadConversations()
            assertEquals(1, loaded.size)
            assertEquals(1, store.search(loaded, "phosphate").size)
            assertEquals(0, store.search(loaded, "nonexistent").size)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun emptyReplyLeftByAKilledAppIsDroppedOnLoad() {
        val dir = Files.createTempDirectory("cloudless-placeholder-test").toFile()
        try {
            val store = ChatStore(dir)
            val question = ChatMessage(role = MessageRole.USER, content = "Plan a trip")
            val placeholder = ChatMessage(role = MessageRole.ASSISTANT, content = "", modelLabel = "Mini")
            val thinkingOnly = ChatMessage(role = MessageRole.ASSISTANT, content = "", reasoning = "Working")
            val emptyQuestion = ChatMessage(role = MessageRole.USER, content = "")
            store.saveConversations(
                listOf(
                    Conversation(title = "Trip", messages = listOf(question, placeholder)),
                    Conversation(title = "Kept", messages = listOf(question, thinkingOnly, emptyQuestion))
                )
            )
            val loaded = store.loadConversations()
            assertEquals(listOf(question.id), loaded[0].messages.map { it.id })
            // A reply that only got as far as thinking is kept, and so is anything the user sent.
            assertEquals(listOf(question.id, thinkingOnly.id, emptyQuestion.id), loaded[1].messages.map { it.id })
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun replyActionsOfferRegenerateOnAReplyWithNoAnswerText() {
        // Stopped while thinking: nothing to copy, but the reply can be tried again.
        assertEquals(ReplyActions(copy = false, regenerate = true), replyActions(content = "", isLastAssistant = true, isStreaming = false))
        assertEquals(ReplyActions(copy = true, regenerate = true), replyActions(content = "Hi", isLastAssistant = true, isStreaming = false))
        assertEquals(ReplyActions(copy = true, regenerate = false), replyActions(content = "Hi", isLastAssistant = false, isStreaming = false))
        assertFalse(replyActions(content = "  ", isLastAssistant = false, isStreaming = false).any)
        assertFalse(replyActions(content = "Hi", isLastAssistant = true, isStreaming = true).any)
    }

    @Test
    fun chatEndingWithAQuestionOffersTryAgain() {
        val question = ChatMessage(role = MessageRole.USER, content = "Plan a trip")
        val reply = ChatMessage(role = MessageRole.ASSISTANT, content = "Start with the dates.")
        val followUp = ChatMessage(role = MessageRole.USER, content = "And what should I pack?")
        // Nothing under the last question, so it can be asked again.
        assertTrue(offersTryAgain(listOf(question), isGenerating = false))
        assertTrue(offersTryAgain(listOf(question, reply, followUp), isGenerating = false))
        // The chat ends with a reply, a reply is on its way, or there is no chat yet.
        assertFalse(offersTryAgain(listOf(question, reply), isGenerating = false))
        assertFalse(offersTryAgain(listOf(question), isGenerating = true))
        assertFalse(offersTryAgain(listOf(question, reply, followUp), isGenerating = true))
        assertFalse(offersTryAgain(emptyList(), isGenerating = false))
        assertFalse(offersTryAgain(emptyList(), isGenerating = true))
    }

    @Test
    fun chatCutOffBeforeItsReplyOffersTryAgainOnceItIsLoadedAgain() {
        val dir = Files.createTempDirectory("cloudless-tryagain-test").toFile()
        try {
            val store = ChatStore(dir)
            val question = ChatMessage(role = MessageRole.USER, content = "Plan a trip")
            val reply = ChatMessage(role = MessageRole.ASSISTANT, content = "Start with the dates.")
            val followUp = ChatMessage(role = MessageRole.USER, content = "And what should I pack?")
            val placeholder = ChatMessage(role = MessageRole.ASSISTANT, content = "", modelLabel = "Mini")
            val thinkingOnly = ChatMessage(role = MessageRole.ASSISTANT, content = "", reasoning = "Working")
            store.saveConversations(
                listOf(
                    Conversation(title = "Cut off", messages = listOf(question, reply, followUp, placeholder)),
                    Conversation(title = "Answered", messages = listOf(question, reply)),
                    Conversation(title = "Thinking", messages = listOf(question, thinkingOnly))
                )
            )
            val loaded = store.loadConversations()
            // The app was closed before the first word: the chat now ends with the question.
            assertEquals(followUp.id, loaded[0].messages.last().id)
            assertTrue(offersTryAgain(loaded[0].messages, isGenerating = false))
            assertFalse(offersTryAgain(loaded[1].messages, isGenerating = false))
            // A reply that got as far as thinking is kept and has its own Regenerate.
            assertFalse(offersTryAgain(loaded[2].messages, isGenerating = false))
            assertTrue(replyActions(loaded[2].messages.last().content, isLastAssistant = true, isStreaming = false).regenerate)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun chatListFollowsAGrowingReplyOnlyUntilTheUserScrollsAway() {
        // A new last message is always brought into view.
        assertEquals(TimelineScroll.SHOW_LAST_MESSAGE, timelineScrollFor(isNewLastMessage = true, followingEnd = false, userDragging = false))
        assertEquals(TimelineScroll.SHOW_LAST_MESSAGE, timelineScrollFor(isNewLastMessage = true, followingEnd = true, userDragging = false))
        // While the reply grows, a reader at the end keeps seeing the newest text, not the top of the reply.
        assertEquals(TimelineScroll.FOLLOW_END, timelineScrollFor(isNewLastMessage = false, followingEnd = true, userDragging = false))
        // Once they scroll away, or while a finger is on the list, new text does not move it.
        assertEquals(TimelineScroll.STAY, timelineScrollFor(isNewLastMessage = false, followingEnd = false, userDragging = false))
        assertEquals(TimelineScroll.STAY, timelineScrollFor(isNewLastMessage = false, followingEnd = false, userDragging = true))
        assertEquals(TimelineScroll.STAY, timelineScrollFor(isNewLastMessage = false, followingEnd = true, userDragging = true))
    }

    @Test
    fun chatEndingWithAQuestionOpensAtTheEndOfThatQuestion() {
        // "No reply was saved." sits under the question, so a pasted question taller than the list must not hide it.
        assertEquals(PAST_MESSAGE_END, lastMessageScrollOffset(MessageRole.USER))
        // A reply is still read from its top.
        assertEquals(0, lastMessageScrollOffset(MessageRole.ASSISTANT))
    }

    @Test
    fun corruptConversationsFileIsKeptAsideInsteadOfOverwritten() {
        val dir = Files.createTempDirectory("cloudless-corrupt-test").toFile()
        try {
            val corrupt = "[{\"id\":\"a\",\"title\":\"Trip notes\",\"messages\":[{\"id\":\"m\",\"content\":\"Book the"
            File(dir, "conversations.json").writeText(corrupt)
            val store = ChatStore(dir)
            assertTrue(store.loadConversations().isEmpty())
            store.saveConversations(listOf(Conversation(title = "New")))
            val backups = dir.listFiles().orEmpty().filter { it.name.startsWith("conversations.corrupt-") }
            assertEquals(1, backups.size)
            assertEquals(corrupt, backups.single().readText())
            assertEquals("New", store.loadConversations().single().title)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun cancellableCloseUnblocksBlockingSocketReadOnCancel() = runBlocking {
        ServerSocket(0, 1, InetAddress.getByName("127.0.0.1")).use { server ->
            val accepted = CountDownLatch(1)
            val serverThread = Thread {
                runCatching {
                    server.accept().use { peer ->
                        accepted.countDown()
                        // Hold peer open silently until the client closes on cancel.
                        peer.getInputStream().read()
                    }
                }
            }.apply {
                isDaemon = true
                start()
            }

            Socket("127.0.0.1", server.localPort).use { client ->
                client.soTimeout = 30_000
                assertTrue("Server accepted connection", accepted.await(2, TimeUnit.SECONDS))

                val enteredRead = CountDownLatch(1)
                val closeInvoked = AtomicBoolean(false)
                val sawCancel = AtomicBoolean(false)

                val job = launch(Dispatchers.Default) {
                    try {
                        withCancellableClose(
                            closeOnCancel = {
                                closeInvoked.set(true)
                                runCatching { client.shutdownInput() }
                                runCatching { client.close() }
                            }
                        ) {
                            BufferedReader(InputStreamReader(client.getInputStream())).use { reader ->
                                enteredRead.countDown()
                                reader.readLine()
                            }
                        }
                    } catch (_: CancellationException) {
                        sawCancel.set(true)
                    }
                }

                assertTrue("Coroutine entered blocking read", enteredRead.await(2, TimeUnit.SECONDS))
                Thread.sleep(50)

                val startNs = System.nanoTime()
                job.cancel()
                withTimeout(2_000L) { job.join() }
                val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs)

                assertTrue("Cancellation closed the socket", closeInvoked.get())
                assertTrue("Client socket was closed", client.isClosed)
                assertTrue("Coroutine ended with CancellationException", sawCancel.get())
                assertTrue("Cancelled read returned promptly (took ${elapsedMs}ms)", elapsedMs < 2_000L)
            }
            serverThread.join(1_000)
        }
    }

    @Test
    fun cancellableCloseSkipsCallbackOnNormalCompletionAndErrors() = runBlocking {
        val normalClosed = AtomicBoolean(false)
        val value = withCancellableClose(closeOnCancel = { normalClosed.set(true) }) { "ok" }
        assertEquals("ok", value)
        assertFalse(normalClosed.get())

        val errorClosed = AtomicBoolean(false)
        try {
            withCancellableClose<Unit>(closeOnCancel = { errorClosed.set(true) }) {
                throw IllegalStateException("boom")
            }
            fail("Expected IllegalStateException")
        } catch (e: IllegalStateException) {
            assertEquals("boom", e.message)
        }
        assertFalse(errorClosed.get())
    }

    @Test
    fun donutSlicesNormalizePositiveFractionalTotalsAndHandleZeroTotal() {
        val fractional = computeDonutSlices(listOf(0.2, 0.3))
        val scaled = computeDonutSlices(listOf(20.0, 30.0))
        assertEquals(2, fractional.size)
        assertEquals(scaled.size, fractional.size)
        for (i in fractional.indices) {
            assertEquals(scaled[i].colorIndex, fractional[i].colorIndex)
            assertEquals(scaled[i].startAngle, fractional[i].startAngle, 0.01f)
            assertEquals(scaled[i].sweepAngle, fractional[i].sweepAngle, 0.01f)
        }
        // 40% = 144deg (minus 2deg gap -> 142deg), 60% = 216deg (minus 2deg gap -> 214deg).
        assertEquals(-90f, fractional[0].startAngle, 0.01f)
        assertEquals(142f, fractional[0].sweepAngle, 0.01f)
        assertEquals(54f, fractional[1].startAngle, 0.01f)
        assertEquals(214f, fractional[1].sweepAngle, 0.01f)

        // Single fractional positive slice renders a complete 360-degree ring.
        val single = computeDonutSlices(listOf(0.25))
        assertEquals(1, single.size)
        assertEquals(-90f, single[0].startAngle, 0.01f)
        assertEquals(360f, single[0].sweepAngle, 0.01f)

        // Zero-valued slices are omitted while preserving legend color indices.
        val withZero = computeDonutSlices(listOf(0.0, 0.25, 0.75))
        assertEquals(2, withZero.size)
        assertEquals(1, withZero[0].colorIndex)
        assertEquals(2, withZero[1].colorIndex)
        assertEquals(88f, withZero[0].sweepAngle, 0.01f)
        assertEquals(268f, withZero[1].sweepAngle, 0.01f)

        // Zero, negative, NaN, and empty totals return no slices.
        assertTrue(computeDonutSlices(emptyList()).isEmpty())
        assertTrue(computeDonutSlices(listOf(0.0, 0.0)).isEmpty())
        assertTrue(computeDonutSlices(listOf(-1.0, Double.NaN, Double.POSITIVE_INFINITY)).isEmpty())
    }

    /** WCAG 2 contrast ratio between two opaque colours. */
    private fun contrastRatio(a: Color, b: Color): Double {
        fun channel(v: Float): Double = if (v <= 0.04045f) v / 12.92 else ((v + 0.055) / 1.055).pow(2.4)
        fun luminance(c: Color): Double = 0.2126 * channel(c.red) + 0.7152 * channel(c.green) + 0.0722 * channel(c.blue)
        val (light, dark) = listOf(luminance(a), luminance(b)).sortedDescending()
        return (light + 0.05) / (dark + 0.05)
    }

    @Test
    fun mutedTextMeetsContrastOnEveryBackgroundInBothAppearances() {
        assertEquals(21.0, contrastRatio(Color.White, Color.Black), 0.001)
        for ((name, palette) in listOf("Daylight" to DaylightPalette, "Twilight" to TwilightPalette)) {
            val backgrounds = listOf("canvas" to palette.canvas, "surface" to palette.surface, "elevated surface" to palette.surfaceElevated)
            for ((where, background) in backgrounds) {
                val ratio = contrastRatio(palette.inkMuted, background)
                assertTrue("$name muted text on $where is %.2f:1, below 4.5:1".format(Locale.US, ratio), ratio >= 4.5)
            }
        }
    }

    @Test
    fun appearanceChoiceDecidesDarkAndOnlySystemFollowsThePhone() {
        // The system bar icons use this answer too, so Daylight on a dark phone gets dark icons.
        for (systemDark in listOf(true, false)) {
            assertEquals(systemDark, usesDarkAppearance(AppearancePreference.SYSTEM, systemDark))
            assertFalse(usesDarkAppearance(AppearancePreference.LIGHT, systemDark))
            assertTrue(usesDarkAppearance(AppearancePreference.DARK, systemDark))
        }
    }

    @Test
    fun donutLegendNamesEachSliceInItsColour() {
        val donut = CloudlessChartParser.parseSpec(
            """{"type":"donut","title":"Budget","labels":["Rent","Food","Transport"],"series":[{"name":"Spend","values":[1200,450,150]}]}"""
        )!!
        assertEquals(listOf(LegendEntry("Rent", 0), LegendEntry("Food", 1), LegendEntry("Transport", 2)), chartLegendEntries(donut))
        // Each entry carries the colour index its slice is drawn with.
        assertEquals(computeDonutSlices(donut.series.single().values).map { it.colorIndex }, chartLegendEntries(donut).map { it.colorIndex })
        assertEquals(chartLegendEntries(donut), chartLegendEntries(donut.copy(type = "PIE")))
        // A label without a name is left out, and its neighbours keep their own colours.
        assertEquals(listOf(LegendEntry("Rent", 0), LegendEntry("Transport", 2)), chartLegendEntries(donut.copy(labels = listOf("Rent", " ", "Transport"))))

        // Other charts still name their series, a donut without labels falls back to that, and a KPI card has no legend.
        val bar = donut.copy(type = "bar", series = donut.series + CloudlessChartSeries("Plan", listOf(1000.0, 500.0, 200.0)))
        assertEquals(listOf(LegendEntry("Spend", 0), LegendEntry("Plan", 1)), chartLegendEntries(bar))
        assertEquals(listOf(LegendEntry("Spend", 0)), chartLegendEntries(donut.copy(labels = emptyList())))
        assertTrue(chartLegendEntries(donut.copy(type = "kpi")).isEmpty())
    }

    @Test
    fun axisLabelsSitUnderTheirPointsAndThinOutBeforeTheyTouch() {
        // Four short labels under four groups of bars in a 400 px row. All are shown, each centred on its group.
        val shortWidths = List(4) { 40 }
        val shortStarts = axisLabelStarts(shortWidths, List(4) { (it + 0.5f) * 100f }, rowWidth = 400)
        assertEquals(listOf(30, 130, 230, 330), shortStarts)
        assertEquals(1, axisLabelStep(shortWidths, shortStarts, gap = 12))

        // Twelve month names cannot sit side by side in 900 px, so every second one is shown.
        val monthWidths = listOf(90, 100, 70, 60, 50, 60, 55, 85, 130, 100, 125, 125)
        val monthStarts = axisLabelStarts(monthWidths, List(12) { (it + 0.5f) * 75f }, rowWidth = 900)
        assertTrue(monthStarts[0] + monthWidths[0] > monthStarts[1])
        val step = axisLabelStep(monthWidths, monthStarts, gap = 12)
        assertEquals(2, step)
        monthWidths.indices.filter { it % step == 0 }.zipWithNext().forEach { (a, b) ->
            assertTrue("labels $a and $b touch", monthStarts[a] + monthWidths[a] + 12 <= monthStarts[b])
        }

        // On a line chart the first and last labels belong to the edges, and stay inside the row.
        assertEquals(listOf(0, 170, 340), axisLabelStarts(listOf(60, 60, 60), listOf(0f, 200f, 400f), rowWidth = 400))
        // A label wider than the row starts at its left edge.
        assertEquals(listOf(0), axisLabelStarts(listOf(500), listOf(200f), rowWidth = 400))

        // When nothing fits, only the first label is shown.
        assertEquals(3, axisLabelStep(listOf(500, 500, 500), listOf(0, 0, 0), gap = 12))
        assertEquals(1, axisLabelStep(listOf(50), listOf(0), gap = 12))
        assertEquals(1, axisLabelStep(emptyList(), emptyList(), gap = 12))
    }

    @Test
    fun draftBucketIsolatesDraftsPerConversation() {
        val bucket = DraftBucket()
        bucket.save("conv-a", "Hello A")
        bucket.save("conv-b", "Hello B")
        bucket.save(null, "Unsent new chat")

        assertEquals("Hello A", bucket.load("conv-a"))
        assertEquals("Hello B", bucket.load("conv-b"))
        assertEquals("Unsent new chat", bucket.load(null))

        bucket.clear("conv-a")
        assertEquals("", bucket.load("conv-a"))
        assertEquals("Hello B", bucket.load("conv-b"))
    }

    @Test
    fun regenerateAndStarterPromptsKeepTheTextTypedInTheComposer() {
        val bucket = DraftBucket()
        bucket.save("conv-a", "follow-up")
        // Regenerate sends the earlier question, so the unsent follow-up stays.
        assertEquals("follow-up", composerTextAfterSend(bucket, "conv-a", "conv-a", "follow-up", overrideText = "Earlier question"))
        assertEquals("follow-up", bucket.load("conv-a"))

        // A starter prompt opens a new chat, and the typed text moves with it.
        bucket.save(null, "half a thought")
        assertEquals("half a thought", composerTextAfterSend(bucket, null, "conv-b", "half a thought", overrideText = "Starter prompt"))
        assertEquals("", bucket.load(null))
        assertEquals("half a thought", bucket.load("conv-b"))

        // Sending the composer's own text clears it, as before.
        assertEquals("", composerTextAfterSend(bucket, "conv-a", "conv-a", "follow-up", overrideText = null))
        assertEquals("", bucket.load("conv-a"))
        bucket.save(null, "First message")
        assertEquals("", composerTextAfterSend(bucket, null, "conv-c", "First message", overrideText = null))
        assertEquals("", bucket.load(null))
        assertEquals("", bucket.load("conv-c"))
    }
}

/**
 * Reads a JSON null the way Android's JSONObject does, as the word "null". The JSON library
 * these tests run on returns the fallback instead, so it cannot show the bug by itself.
 */
private class AndroidLikeJson(text: String) : JSONObject(text) {
    init {
        // Objects inside this one read a null the same way.
        for (key in keys().asSequence().toList()) put(key, androidLike(get(key)))
    }

    override fun optString(key: String?, defaultValue: String): String = opt(key)?.toString() ?: defaultValue
}

private fun androidLike(value: Any): Any = when (value) {
    is JSONArray -> JSONArray().also { out -> for (i in 0 until value.length()) out.put(androidLike(value.get(i))) }
    is JSONObject -> AndroidLikeJson(value.toString())
    else -> value
}
