package ai.cloudless.android.models

/** A plain request for a picture, and what to draw. */
data class ImageIntent(val isImageRequest: Boolean, val imagePrompt: String)

/**
 * The desktop picture-request rule (`detectImageIntent` in apps/server/src/runtime/imageRuntime.ts),
 * copied so the phone answers "draw a cat" with a picture and leaves charts, code and questions to
 * the chat model. `packages/shared/fixtures/image-intent-cases.json` holds the cases all three apps
 * must agree on.
 */
object ImageIntentDetector {
    private val NONE = ImageIntent(false, "")
    private const val MAX_INTENT_CHARS = 600

    private const val IMAGE_NOUNS =
        """images?|pictures?|pics?|photos?|photographs?|illustrations?|drawings?|paintings?|sketch(?:es)?|artworks?|art|portraits?|logos?|wallpapers?|icons?|posters?|scenes?|renders?|renderings?|avatars?|banners?|stickers?|selfies?|headshots?|mascots?|album\s+covers?|cover\s+art|concept\s+art|pixel\s+art|digital\s+art|watercolou?rs?|cartoons?|comics?|profile\s+pic(?:ture)?s?|pfps?|(?:desktop|phone|lock\s?screen|zoom|iphone|android)\s+backgrounds?|thumbnails?"""
    private const val NOUN_HEAD_FOLLOWER =
        """(?=\s*$|\s*[,.!?;:]|\s+(?:of|for|showing|depicting|featuring|with|where|that|in|about|on|from|inspired|like|based|please|pls|thanks?|in\s+the\s+style)\b)"""
    private const val MODIFIER =
        """(?:(?!(?:with|for|of|and|or|to|that|in|on|from|about|using|which|who|so|but)\b)[\w'’-]+\s+)"""
    private const val QUESTION_LEAD =
        """(?:is|are|was|were|does|did|has|have|had|could|should)(?:n['’]?t)?|can(?:['’]?t|not)?|don['’]?t|won['’]?t|would(?:n['’]?t(?!\s+(?:mind|hate)\b)|(?!\s+(?:love|like)\b))|will|what|why(?!\s+not\b)|how|when|where|explain|describe|summari[sz]e|tell|define|do(?=\s+(?:i|you|we|they|people)\b)"""
    private const val DO_QUESTION_LEAD = """do(?!\s+(?:me\s+|us\s+)?(?:an?|another|some|one|two|three|four|\d+)\b)"""
    private const val STRONG_VERBS = "draw|paint|sketch|illustrate|doodle"
    private const val WEAK_VERBS =
        "generate|create|make|render|produce|design|craft|show|give|get|imagine|visualize|visualise|send"

    private fun ci(pattern: String) = Regex(pattern, RegexOption.IGNORE_CASE)

    private val GENERIC_NOUNS =
        ci("""^(?:an?\s+|the\s+|some\s+)?(?:images?|pictures?|pics?)\s+(?:of|showing|depicting|featuring|with|where)\s+""")
    private val NON_IMAGE_OBJECT =
        ci("""\b(?:charts?|graphs?|diagrams?|plots?|flow\s?charts?|histograms?|scatter\s?plots?|mind\s?maps?|timelines?|org(?:anization(?:al)?)?\s+charts?|wireframes?|schematics?|tables?|spreadsheets?|infographics?|venn|gantt|erds?|outlines?|uml|dashboards?)\b""")
    private val TECH_SIGNAL =
        ci("""\b(?:svg|html|css|ascii|mermaid|plantuml|uml|tikz|latex|matplotlib|seaborn|plotly|d3(?:\.js)?|javascript|typescript|c\+\+|golang|sql|regex|json|yaml|xml|jsx|tsx|opengl|webgl|webgpu|three\s*\.?\s*js|threejs|3js|r3f|react[-\s]?three|babylon(?:\.?js)?|p5(?:\.?js)?|pixi(?:\.?js)?|phaser|a-frame|playcanvas|html5?\s+canvas|canvas\s+(?:api|element|game|animation|demo|app|scene|code|render(?:ing)?)|shader|glsl|wgsl|unity|unreal|godot|blender|interactive|playable|simulation)\b|\b(?:in|using|with)\s+(?:python|java|rust|swift|go|react|vue|kotlin|ruby|php|pillow|pil|opencv|node|3d)\b|\b3d\s+(?:scene|world|city|app|demo|viewer|game|model|environment|canvas)\b|\bpython\s+(?:code|script|program)\b|\bhow\s+(?:do|can|to|would|should)\b""")
    private val TECH_FRAME =
        ci("""\b(?:code|script|snippet|component|function|program|programme|algorithm|api|prompt|alt[-\s]text|caption|description|filename)\b""")
    private val IDIOMS = listOf(
        """\bdraw(?:s|ing)?\s+(?:up|on|upon|from|out|in|near|back|down|together|to\s+a\s+close)\b""",
        """\bdraw(?:s|ing)?\s+(?:a\s+|the\s+|your\s+|my\s+|some\s+)?(?:conclusions?|comparisons?|parallels?|distinctions?|lines?\s+between|line\b|attention|inspiration|lots|straws|blood|blank|breath|criticism|fire|ire|cards?|crowds?|interest|support|closer|lessons?|salary|pension|water|bath)\b""",
        """\bpaint(?:s|ing)?\s+(?:a\s+)?(?:vivid\s+|clear\s+|bleak\s+|rosy\s+|grim\s+|full\s+|different\s+|complete\s+)?picture\s+of\s+(?:what|how|why|who|life|the\s+(?:situation|economy|state|future|past))\b""",
        """\bpaint(?:s|ing)?\s+(?:the\s+town|yourself|myself|themselves|them|him|her|us)\b""",
        """\bmake(?:s)?\s+a\s+scene\b(?!\s+(?:of|with|showing|depicting|where|featuring))""",
        """\bsketch(?:es|ing)?\s+(?:out\s+)?(?:a\s+|the\s+|an\s+)?(?:plan|outline|idea|proposal|strategy|architecture|approach|roadmap|design\s+doc|spec)\b""",
        """\billustrat(?:e|es|ing)\s+(?:how|why|what|the\s+(?:point|concept|idea|difference)|this\s+point|my\s+point|with\s+an?\s+example)\b""",
        """\b(?:the\s+)?(?:big|bigger|full|whole)\s+picture\b""",
        """\bget\s+the\s+picture\b|\bpicture\s+this\b|\bin\s+the\s+picture\b""",
    ).map(::ci)
    private val LEADING_FILLER =
        ci("""^(?:(?:hey|hi|ok(?:ay)?|so|yo|cloudless)[,!.\s]+)*(?:(?:please|pls|kindly)\s+)?(?:(?:can|could|would|will)\s+you\s+(?:please\s+)?|i\s+(?:want|need|would\s+like|'d\s+like|’d\s+like)\s+(?:you\s+to\s+)?|i'd\s+love\s+(?:you\s+to\s+|it\s+if\s+you\s+could\s+)?|let'?s\s+|go\s+ahead\s+and\s+|try\s+to\s+|help\s+me\s+)?(?:please\s+)?""")
    private val TRAILING_FILLER =
        ci("""(?:[\s,]+(?:for\s+me|for\s+us|please|pls|thanks?|thank\s+you|thx|now|quickly|real\s+quick))+[\s.!?]*$|[\s.!?]+$""")
    private val MEDIUM_WORDS =
        ci("""\b(?:watercolou?r|oil|acrylic|gouache|ink|pencil|charcoal|pastel|crayon|painting|drawing|sketch|illustration|line\s?art|pixel\s?art|vector|cartoon|anime|comic)\b""")
    private val SENTENCE_SPLIT = Regex("""(?<=[.!?;])\s+""")
    private val FRAME_SPLIT = ci("""\s+(?:of|showing|depicting|featuring|where)\s+""")
    private val VAGUE_OBJECT = ci("""^(?:it|this|that|something|anything)$""")
    private val ENDS_WITH_QUESTION = Regex("""\?[^\p{L}\p{N}]*$""")
    private val YOU = ci("""\byou\b""")
    private val STRONG = ci("""^($STRONG_VERBS)(?:s|ing)?\s+(?:me\s+|us\s+)?(.+)$""")
    private val WEAK = ci(
        """^(?:$WEAK_VERBS)(?:s|ing)?\s+(?:me\s+|us\s+)?(?:up\s+)?((?:(?:an?|the|some|one|two|three|four|\d+|another|few|couple\s+of)\s+)?$MODIFIER{0,4}?(?:$IMAGE_NOUNS)$NOUN_HEAD_FOLLOWER.*)$"""
    )
    private fun nounLed(questionLead: String) = ci(
        """^(?:(?:i\s+(?:want|need|would\s+like|'d\s+like)|can\s+i\s+(?:get|have|see)|may\s+i\s+have)\s+)?((?:an?\s+|the\s+|some\s+)?(?:(?!(?:$questionLead)\b(?!-))$MODIFIER){0,3}?(?:$IMAGE_NOUNS)\s+(?:of|showing|depicting|featuring)\s+.+)$"""
    )
    private val NOUN_LED = nounLed(QUESTION_LEAD)
    private val NOUN_LED_ASKED = nounLed("$QUESTION_LEAD|$DO_QUESTION_LEAD")
    private val QUOTES = Regex("""^["'“”‘’]+|["'“”‘’]+$""")
    private val SPACES = Regex("""\s+""")

    fun detect(text: String?): ImageIntent {
        val input = (text ?: "").replace(SPACES, " ").trim()
        if (input.isEmpty() || input.length > MAX_INTENT_CHARS) return NONE
        if (TECH_SIGNAL.containsMatchIn(input)) return NONE
        if (IDIOMS.any { it.containsMatchIn(input) }) return NONE

        val sentences = input.split(SENTENCE_SPLIT).map { it.trim() }.filter { it.isNotEmpty() }
        // The ask is the opening or closing line; a sentence buried in the middle is content.
        val candidates = if (sentences.size <= 2) sentences else listOf(sentences.first(), sentences.last())
        for (sentence in candidates) {
            val found = detectInSentence(sentence) ?: continue
            return ImageIntent(true, found.imagePrompt.ifEmpty { cleanPrompt(input) })
        }
        return NONE
    }

    private fun cleanPrompt(raw: String): String {
        var text = raw.trim().replaceFirst(Regex("""^[:\-–—,\s]+"""), "")
        repeat(3) { text = text.replaceFirst(TRAILING_FILLER, "").trim() }
        text = text.replaceFirst(GENERIC_NOUNS, "")
        return text.replace(QUOTES, "").replace(SPACES, " ").trim()
    }

    private fun strongVerbPrompt(verb: String, obj: String): String {
        if (MEDIUM_WORDS.containsMatchIn(obj)) return obj
        val lead = verb.lowercase()
        return when {
            lead.startsWith("paint") -> "painting of $obj"
            lead.startsWith("sketch") -> "sketch of $obj"
            lead.startsWith("illustrat") -> "illustration of $obj"
            lead.startsWith("doodle") -> "doodle of $obj"
            else -> "drawing of $obj"
        }
    }

    private fun frameOf(phrase: String): String = phrase.split(FRAME_SPLIT).first()

    private fun detectInSentence(sentence: String): ImageIntent? {
        val body = sentence.replaceFirst(LEADING_FILLER, "").trim()
        if (body.isEmpty()) return null

        STRONG.find(body)?.let { match ->
            val obj = cleanPrompt(match.groupValues[2])
            if (obj.isEmpty()) return null
            if (VAGUE_OBJECT.matches(obj)) return ImageIntent(true, "")
            val lead = obj.split(SPACES).take(5).joinToString(" ")
            if (NON_IMAGE_OBJECT.containsMatchIn(lead) || TECH_FRAME.containsMatchIn(frameOf(lead))) return null
            return ImageIntent(true, strongVerbPrompt(match.groupValues[1], obj))
        }

        WEAK.find(body)?.let { match ->
            val phrase = match.groupValues[1]
            val frame = frameOf(phrase)
            if (NON_IMAGE_OBJECT.containsMatchIn(frame) || TECH_FRAME.containsMatchIn(frame)) return null
            return ImageIntent(true, cleanPrompt(phrase))
        }

        // "Can you do pixel art of a dragon?" ends with a question mark and is still a request.
        val leading = LEADING_FILLER.find(sentence)?.value.orEmpty()
        val asked = ENDS_WITH_QUESTION.containsMatchIn(sentence) && !YOU.containsMatchIn(leading)
        (if (asked) NOUN_LED_ASKED else NOUN_LED).find(body)?.let { match ->
            val phrase = match.groupValues[1]
            val frame = frameOf(phrase)
            if (NON_IMAGE_OBJECT.containsMatchIn(frame) || TECH_FRAME.containsMatchIn(frame)) return null
            return ImageIntent(true, cleanPrompt(phrase))
        }
        return null
    }
}
