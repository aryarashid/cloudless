package ai.cloudless.android

import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.CloudlessChartParser
import ai.cloudless.android.models.Conversation
import ai.cloudless.android.models.MessageRole
import ai.cloudless.android.models.MessageSegment
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.models.ModelRole
import ai.cloudless.android.models.PromptRouter
import ai.cloudless.android.models.ThinkParser
import ai.cloudless.android.storage.ChatStore
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.file.Files

class CloudlessAndroidTest {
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
}
