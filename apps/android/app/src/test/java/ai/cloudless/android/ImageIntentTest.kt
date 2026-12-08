package ai.cloudless.android

import ai.cloudless.android.models.ImageIntent
import ai.cloudless.android.models.ImageIntentDetector
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ImageIntentTest {
    /** The cases desktop's own test checks against its rule, so the phone and the computer agree. */
    private fun sharedCases(): JSONArray {
        val candidates = listOf(
            File("../../../packages/shared/fixtures/image-intent-cases.json"),
            File("../../packages/shared/fixtures/image-intent-cases.json"),
            File("packages/shared/fixtures/image-intent-cases.json"),
        )
        val file = candidates.firstOrNull { it.isFile }
            ?: error("image-intent-cases.json not found from ${File(".").absolutePath}")
        return JSONArray(file.readText())
    }

    @Test
    fun matchesTheDesktopRuleOnEverySharedCase() {
        val cases = sharedCases()
        assertTrue(cases.length() > 60)
        val failures = mutableListOf<String>()
        for (i in 0 until cases.length()) {
            val case = cases.getJSONObject(i)
            val text = case.getString("text")
            val expected = ImageIntent(case.getBoolean("isImageRequest"), case.getString("imagePrompt"))
            val actual = ImageIntentDetector.detect(text)
            if (actual != expected) failures += "$text: expected $expected, got $actual"
        }
        assertEquals(failures.joinToString("\n"), 0, failures.size)
    }

    @Test
    fun readsTheBeachRequestFromTheScreenshot() {
        assertEquals(ImageIntent(true, "a beach"), ImageIntentDetector.detect("Can you make an image of a beach"))
        assertEquals(ImageIntent(false, ""), ImageIntentDetector.detect("What can we make?"))
    }
}
