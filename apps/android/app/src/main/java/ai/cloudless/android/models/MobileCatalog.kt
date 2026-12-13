package ai.cloudless.android.models

import org.json.JSONArray
import org.json.JSONObject
import java.text.Normalizer
import java.util.UUID
import java.util.Locale

enum class ModelRole(val label: String, val barCount: Int) {
    FAST("Fast", 1),
    BALANCED("Balanced", 2),
    SMART("Smart", 3)
}

enum class AppearancePreference(val label: String) {
    SYSTEM("System"),
    LIGHT("Daylight"),
    DARK("Twilight");

    companion object {
        fun fromStored(value: String?): AppearancePreference =
            entries.firstOrNull { it.name.equals(value, ignoreCase = true) } ?: SYSTEM
    }
}

sealed class ModelSelection {
    data object Auto : ModelSelection()
    data class Specific(val modelId: String) : ModelSelection()

    fun displayName(): String = when (this) {
        Auto -> "Auto"
        is Specific -> MobileCatalog.model(modelId)?.shortName ?: modelId
    }
}

data class MobileModelDefinition(
    val id: String,
    val displayName: String,
    val shortName: String,
    val family: String,
    val role: ModelRole,
    val tagline: String,
    val description: String,
    val parameterLabel: String,
    val quantization: String,
    val minRamGB: Int,
    val recommendedRamGB: Int,
    val sizeBytes: Long,
    val contextLength: Int,
    val hfRepo: String,
    val hfFile: String,
    val hfRevision: String,
    val sha256: String
) {
    val downloadUrl: String
        get() = "https://huggingface.co/$hfRepo/resolve/$hfRevision/$hfFile"

    val formattedSize: String
        get() = formatBytes(sizeBytes)
}

object MobileCatalog {
    val all: List<MobileModelDefinition> = listOf(
        MobileModelDefinition(
            id = "qwen3.5-0.8b",
            displayName = "Qwen 3.5 Mini",
            shortName = "Mini",
            family = "Qwen",
            role = ModelRole.FAST,
            tagline = "Instant replies on any Android phone.",
            description = "Compact 0.8B model that loads in seconds and stays responsive on every phone with 4 GB RAM or more.",
            parameterLabel = "0.8B",
            quantization = "Q4_K_M",
            minRamGB = 4,
            recommendedRamGB = 6,
            sizeBytes = 532_517_120L,
            contextLength = 4096,
            hfRepo = "unsloth/Qwen3.5-0.8B-GGUF",
            hfFile = "Qwen3.5-0.8B-Q4_K_M.gguf",
            hfRevision = "6ab461498e2023f6e3c1baea90a8f0fe38ab64d0",
            sha256 = "bd258782e35f7f458f8aced1adc053e6e92e89bc735ba3be89d38a06121dc517"
        ),
        MobileModelDefinition(
            id = "qwen3.5-2b",
            displayName = "Qwen 3.5 Swift",
            shortName = "Swift",
            family = "Qwen",
            role = ModelRole.FAST,
            tagline = "Snappy everyday assistant for 6 GB+ devices.",
            description = "Balanced speed and clarity for daily writing, summaries, and quick step-by-step reasoning.",
            parameterLabel = "2B",
            quantization = "Q4_K_M",
            minRamGB = 6,
            recommendedRamGB = 8,
            sizeBytes = 1_280_835_840L,
            contextLength = 4096,
            hfRepo = "unsloth/Qwen3.5-2B-GGUF",
            hfFile = "Qwen3.5-2B-Q4_K_M.gguf",
            hfRevision = "f6d5376be1edb4d416d56da11e5397a961aca8ae",
            sha256 = "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223"
        ),
        MobileModelDefinition(
            id = "qwen3.5-4b",
            displayName = "Qwen 3.5 Everyday",
            shortName = "Everyday",
            family = "Qwen",
            role = ModelRole.SMART,
            tagline = "Deep reasoning for code, math, and analysis.",
            description = "A capable 4B model that reasons step by step on 8 GB+ phones and tablets.",
            parameterLabel = "4B",
            quantization = "Q4_K_M",
            minRamGB = 8,
            recommendedRamGB = 8,
            sizeBytes = 2_740_937_888L,
            contextLength = 8192,
            hfRepo = "unsloth/Qwen3.5-4B-GGUF",
            hfFile = "Qwen3.5-4B-Q4_K_M.gguf",
            hfRevision = "e87f176479d0855a907a41277aca2f8ee7a09523",
            sha256 = "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4"
        ),
        MobileModelDefinition(
            id = "gemma4-e2b",
            displayName = "Gemma 4 Light",
            shortName = "Gemma Light",
            family = "Gemma",
            role = ModelRole.BALANCED,
            tagline = "Natural writing and clear explanations.",
            description = "Google's compact Gemma 4 model tuned for warm prose, multilingual clarity, and structured answers.",
            parameterLabel = "E2B",
            quantization = "Q4_K_M",
            minRamGB = 6,
            recommendedRamGB = 8,
            sizeBytes = 3_106_738_272L,
            contextLength = 4096,
            hfRepo = "unsloth/gemma-4-E2B-it-GGUF",
            hfFile = "gemma-4-E2B-it-Q4_K_M.gguf",
            hfRevision = "0314792d7f1f7e229411f620751375812bb9faf2",
            sha256 = "740185b21d22ceb83a11c3aa62ad5842ef32c70f6096d756bbee85a1e4ec34b8"
        )
    )

    fun model(id: String): MobileModelDefinition? = all.firstOrNull { it.id == id }

    fun recommendedModelIds(ramGB: Int): List<String> = when {
        ramGB >= 8 -> listOf("qwen3.5-2b", "qwen3.5-4b")
        ramGB >= 6 -> listOf("qwen3.5-0.8b", "qwen3.5-2b")
        else -> listOf("qwen3.5-0.8b")
    }

    fun defaultStarterModel(ramGB: Int): MobileModelDefinition =
        if (ramGB >= 6) model("qwen3.5-2b") ?: all.first() else all.first()

    /** Distinguishes the single best first download from secondary device-suited models. */
    fun recommendationLabel(modelId: String, ramGB: Int): String? {
        if (modelId == defaultStarterModel(ramGB).id) return "Best first download"
        if (modelId !in recommendedModelIds(ramGB)) return null
        return when (modelId) {
            "qwen3.5-4b" -> "Deep reasoning"
            "qwen3.5-0.8b" -> "Smallest & fastest"
            else -> "Recommended"
        }
    }
}

data class PromptRouteDecision(
    val role: ModelRole,
    val enableThinking: Boolean,
    val wantsChart: Boolean,
    val reason: String
)

object PromptRouter {
    private val reasoningHints = listOf(
        "prove", "proof", "algorithm", "complexity", "debug", "refactor", "architecture",
        "derive", "calculate", "equation", "integral", "probability", "step by step",
        "compare", "tradeoff", "trade-off", "analyze", "analyse", "sql", "regex",
        "typescript", "swift", "kotlin", "python", "rust", "bug", "error", "fix",
        "swiftui", "mysql", "postgresql", "sqlite",
        "nosql", "regexp", "debugger", "buggy", "bugfix",
        "hotfix", "fixme", "fixup", "sqlalchemy", "psql", "swiftdata", "rustc", "pythonic",
        "proven", "disprove", "analyzer", "analyser", "algorithmic", "recalculate",
        "rustup", "rustfmt", "kotlinx", "mysqli", "mysqldump", "mssql", "xdebug", "pythonpath",
        "ipython", "micropython", "cpython", "swiftlint"
    )
    private val chartVerbs = listOf(
        "plot", "chart", "graph", "visualize", "visualise", "bar chart",
        "line chart", "donut chart", "area chart", "kpi", "scatterplot", "boxplot",
        "barchart", "linechart", "piechart", "subplot", "ggplot",
        "graphique", "graphe", "barplot", "lineplot"
    )
    private val proseOverrides = listOf(
        "thank-you note", "thank you note", "email", "letter", "poem",
        "what is a ", "explain what a ", "define "
    )

    /**
     * A sum such as "17 * 23" or "x² + 3". A number is a run of digits of any script, superscripts,
     * subscripts or fractions. The classes are spelled out because \d and \s mean different things
     * on the test JVM, on an Android phone and on iPhone.
     */
    private val arithmeticRegex =
        Regex("""[\p{Nd}\p{No}]+[\s\p{Z}\u0085]*[*+\-/^×÷][\s\p{Z}\u0085]*[\p{Nd}\p{No}]+""")

    /**
     * The characters stripped from both ends of a prompt, the same list as on iPhone. Kotlin's own
     * trim() keeps U+0085 and U+200B and Swift's keeps U+001C to U+001F, so a prompt right at a
     * length limit took a different route on each phone.
     */
    private fun isEndSpace(c: Char): Boolean =
        c in '\u0009'..'\u000D' || c in '\u001C'..'\u0020' || c == '\u0085' || c == '\u00A0' ||
            c == '\u1680' || c in '\u2000'..'\u200B' || c == '\u2028' || c == '\u2029' ||
            c == '\u202F' || c == '\u205F' || c == '\u3000'

    /**
     * Matches a hint only as a whole word or phrase, with a common ending such as "s", "ed" or "ing".
     * A plain substring test read "paragraph" as "graph" and "trust" as "rust".
     * A letter of the Latin script on either side blocks a match, accented letters included, so
     * the Turkish "bugün" is not "bug" and the French "fixé" is not "fix".
     * A digit or text in another script does not block one, so "python3" and a hint beside Chinese text still count.
     * The text is lowercased and put in NFC form before it is matched, so an accent typed as its own
     * mark is read as part of its letter.
     * A hint that ends in "e" drops it before "ing", so "prove" also matches as "proving".
     */
    private fun wholeWordRegex(hints: List<String>): Regex {
        val withoutE = hints.filter { it.endsWith("e") }.map { it.dropLast(1) + "ing" }
        return Regex(
            """(?<!\p{script=Latin})(?:""" + (hints + withoutE).joinToString("|") { Regex.escape(it) } +
                """)(?:s|es|d|ed|ing|ged|ging|ted|ting)?(?!\p{script=Latin})"""
        )
    }

    private val chartRegex = wholeWordRegex(chartVerbs)
    private val reasoningRegex = wholeWordRegex(reasoningHints)

    /**
     * An error name such as "TypeError", "OSError" or "errorMessage" holds "error" inside a longer
     * word, so it is read from the text as typed. The capital letter inside the name keeps "terror" out.
     */
    private val errorNameRegex = Regex("""[A-Za-z]Errors?(?![a-z])|(?<![A-Za-z])[Ee]rror(?=[A-Z])""")

    /**
     * The same names typed all in one case, such as "keyerror" or "TYPEERROR", read from the lowered
     * text: a whole Latin word that ends in "error" or "errors" and is not "terror" or "terrors".
     */
    private val oneCaseErrorNameRegex =
        Regex("""(?<!\p{script=Latin})(?!terrors?(?!\p{script=Latin}))[a-z]+errors?(?!\p{script=Latin})""")

    fun classify(prompt: String): PromptRouteDecision {
        val trimmed = prompt.trim(::isEndSpace)
        // Hints are matched against this form. The length limits count the text as typed.
        val lower = Normalizer.normalize(trimmed.lowercase(), Normalizer.Form.NFC)

        val hasProseOverride = proseOverrides.any { lower.contains(it) }
        val wantsChart = !hasProseOverride && chartRegex.containsMatchIn(lower)
        if (wantsChart) {
            return PromptRouteDecision(ModelRole.BALANCED, false, true, "Structured chart")
        }

        val hasCodeFence = trimmed.contains("```")
        // "c++" ends in punctuation, so a word boundary cannot follow it.
        val hasReasoningCue = reasoningRegex.containsMatchIn(lower) || lower.contains("c++") ||
            errorNameRegex.containsMatchIn(trimmed) || oneCaseErrorNameRegex.containsMatchIn(lower)
        // A prompt over the length limit is deep whatever it holds, and the sum check is slow on a long run of digits.
        val hasArithmetic = trimmed.length <= 420 && arithmeticRegex.containsMatchIn(lower)
        if (hasCodeFence || hasReasoningCue || hasArithmetic || trimmed.length > 420) {
            return PromptRouteDecision(ModelRole.SMART, true, false, "Deep reasoning")
        }

        if (trimmed.length < 85 && !lower.contains("write ") && !lower.contains("draft ")) {
            return PromptRouteDecision(ModelRole.FAST, false, false, "Quick answer")
        }

        return PromptRouteDecision(ModelRole.BALANCED, false, false, "Everyday writing")
    }

    fun pickInstalledModel(
        decision: PromptRouteDecision,
        installedIds: Collection<String>
    ): MobileModelDefinition? {
        val installed = installedIds.mapNotNull { MobileCatalog.model(it) }
        if (installed.isEmpty()) return null
        installed.firstOrNull { it.role == decision.role }?.let { return it }
        return when (decision.role) {
            ModelRole.SMART -> installed.maxByOrNull { it.sizeBytes }
            ModelRole.FAST -> installed.minByOrNull { it.sizeBytes }
            ModelRole.BALANCED -> installed.sortedBy { it.sizeBytes }[installed.size / 2]
        }
    }
}

data class ParsedAssistantReply(
    val reasoning: String,
    val content: String,
    val isThinking: Boolean
)

object ThinkParser {
    fun parse(raw: String): ParsedAssistantReply {
        val openIdx = raw.indexOf("<think>")
        if (openIdx < 0) {
            return ParsedAssistantReply("", raw, false)
        }
        val afterOpenStart = openIdx + "<think>".length
        val closeIdx = raw.indexOf("</think>", afterOpenStart)
        return if (closeIdx >= 0) {
            val reasoning = raw.substring(afterOpenStart, closeIdx).trim()
            val before = raw.substring(0, openIdx)
            val after = raw.substring(closeIdx + "</think>".length)
            ParsedAssistantReply(reasoning, (before + after).trim(), false)
        } else {
            val reasoning = raw.substring(afterOpenStart).trim()
            val before = raw.substring(0, openIdx).trim()
            ParsedAssistantReply(reasoning, before, true)
        }
    }
}

enum class MessageRole { USER, ASSISTANT }

data class ChatMessage(
    val id: String = UUID.randomUUID().toString(),
    val role: MessageRole,
    val content: String,
    val reasoning: String = "",
    val thinkingSeconds: Double? = null,
    val modelLabel: String? = null,
    val tokensPerSecond: Double? = null,
    val createdAtMs: Long = System.currentTimeMillis(),
    val webQuery: String? = null,
    val sources: List<ai.cloudless.android.engine.WebSource>? = null,
    /** A picture made for this reply: a file name in the chat store's pictures folder. */
    val pictureFile: String? = null
)

data class Conversation(
    val id: String = UUID.randomUUID().toString(),
    val title: String = "New chat",
    val messages: List<ChatMessage> = emptyList(),
    val createdAtMs: Long = System.currentTimeMillis(),
    val updatedAtMs: Long = System.currentTimeMillis()
)

data class CloudlessChartSeries(val name: String, val values: List<Double>) {
    fun tableValue(index: Int): String {
        val value = values.getOrNull(index)?.takeIf { it.isFinite() } ?: return "–"
        // Double.toString switches to exponent form at 1e7 and below 1e-3, so go through a plain decimal.
        return java.math.BigDecimal(value.toString()).stripTrailingZeros().toPlainString()
    }
}

data class CloudlessChartMetric(val label: String, val value: String, val delta: String?)

data class CloudlessChartSpec(
    val type: String,
    val title: String,
    val subtitle: String?,
    val unit: String?,
    val labels: List<String>,
    val series: List<CloudlessChartSeries>,
    val metrics: List<CloudlessChartMetric>,
    val takeaway: String?
)

sealed class MessageSegment {
    data class Markdown(val text: String) : MessageSegment()
    data class Chart(val spec: CloudlessChartSpec) : MessageSegment()
    data object ChartBuilding : MessageSegment()
}

/**
 * The text stored under [key], or [fallback] when the key is missing or holds a JSON null.
 * Android's optString turns a JSON null into the word "null", which would then show on screen.
 */
internal fun JSONObject.textOr(key: String, fallback: String = ""): String =
    if (isNull(key)) fallback else optString(key, fallback)

object CloudlessChartParser {
    private val trailingCommaRegex = Regex(""",\s*([}\]])""")

    fun splitSegments(text: String, isStreaming: Boolean = false): List<MessageSegment> {
        val fence = "```cloudless-chart"
        if (!text.contains(fence)) {
            return if (text.isBlank()) emptyList() else listOf(MessageSegment.Markdown(text))
        }
        val out = mutableListOf<MessageSegment>()
        var cursor = 0
        while (cursor < text.length) {
            val start = text.indexOf(fence, cursor)
            if (start < 0) break
            val prefix = text.substring(cursor, start).trim()
            if (prefix.isNotEmpty()) out.add(MessageSegment.Markdown(prefix))
            val bodyStart = start + fence.length
            val end = text.indexOf("```", bodyStart)
            if (end < 0) {
                out.add(if (isStreaming) MessageSegment.ChartBuilding else MessageSegment.Markdown(text.substring(start)))
                cursor = text.length
                break
            }
            val raw = text.substring(bodyStart, end).trim()
            val spec = parseSpec(raw)
            if (spec != null) {
                out.add(MessageSegment.Chart(spec))
            } else {
                out.add(MessageSegment.Markdown("```json\n$raw\n```"))
            }
            cursor = end + 3
        }
        if (cursor < text.length) {
            val suffix = text.substring(cursor).trim()
            if (suffix.isNotEmpty()) out.add(MessageSegment.Markdown(suffix))
        }
        return out
    }

    /**
     * Straightens curly quotes that stand in for JSON quotes. Curly quotes inside a properly
     * quoted string are text, such as a title, and changing them would break valid JSON.
     */
    private fun straightenQuoteDelimiters(raw: String): String {
        val out = StringBuilder(raw.length)
        var inString = false
        var escaped = false
        for (c in raw) {
            if (inString) {
                if (escaped) escaped = false
                else if (c == '\\') escaped = true
                else if (c == '"') inString = false
                out.append(c)
            } else when (c) {
                '"' -> { inString = true; out.append(c) }
                '\u201C', '\u201D' -> out.append('"')
                '\u2018', '\u2019' -> out.append('\'')
                else -> out.append(c)
            }
        }
        return out.toString()
    }

    /** Straightens every curly quote. This also mends a string that opens straight and closes curly. */
    private fun straightenAllQuotes(raw: String): String = raw
        .replace('“', '"')
        .replace('”', '"')
        .replace('‘', '\'')
        .replace('’', '\'')

    fun parseSpec(raw: String): CloudlessChartSpec? {
        // Keep curly quotes that are text first. Straighten them all only when that does not read.
        val careful = straightenQuoteDelimiters(raw)
        return decodeSpec(careful) ?: straightenAllQuotes(raw).takeIf { it != careful }?.let { decodeSpec(it) }
    }

    private fun decodeSpec(text: String): CloudlessChartSpec? {
        val cleaned = text
            .replace(trailingCommaRegex, "$1")
            .trim()
        return runCatching { JSONObject(cleaned) }.getOrNull()?.let { specFromJson(it) }
    }

    /** Builds the chart from parsed JSON. A field the model set to null counts as left out. */
    internal fun specFromJson(obj: JSONObject): CloudlessChartSpec? {
        return runCatching {
            val declaredType = if (obj.isNull("type")) null else obj.optString("type")
            val title = obj.textOr("title").ifBlank { return null }
            val subtitle = obj.textOr("subtitle").ifBlank { null }
            val unit = obj.textOr("unit").ifBlank { null }
            val takeaway = obj.textOr("takeaway").ifBlank { null }

            val labels = mutableListOf<String>()
            obj.optJSONArray("labels")?.let { arr ->
                for (i in 0 until arr.length()) labels.add(if (arr.isNull(i)) "" else arr.optString(i))
            }

            val series = mutableListOf<CloudlessChartSeries>()
            obj.optJSONArray("series")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    val name = item.textOr("name", "Series ${i + 1}")
                    val vals = mutableListOf<Double>()
                    item.optJSONArray("values")?.let { vArr ->
                        for (j in 0 until vArr.length()) {
                            val value = vArr.optDouble(j)
                            if (!value.isFinite()) return null
                            vals.add(value)
                        }
                    }
                    series.add(CloudlessChartSeries(name, vals))
                }
            }

            val metrics = mutableListOf<CloudlessChartMetric>()
            obj.optJSONArray("metrics")?.let { arr ->
                for (i in 0 until arr.length()) {
                    val item = arr.optJSONObject(i) ?: continue
                    metrics.add(
                        CloudlessChartMetric(
                            label = item.textOr("label"),
                            value = item.textOr("value"),
                            delta = item.textOr("delta").ifBlank { null }
                        )
                    )
                }
            }

            // With no type, the content says what to draw. Nothing to draw is not a chart,
            // so the block stays as JSON the person can read.
            val type = declaredType ?: when {
                series.any { it.values.isNotEmpty() } -> "line"
                metrics.isNotEmpty() -> "kpi"
                else -> return null
            }

            CloudlessChartSpec(type, title, subtitle, unit, labels, series, metrics, takeaway)
        }.getOrNull()
    }
}

fun formatBytes(bytes: Long): String {
    if (bytes <= 0L) return "0 B"
    val kb = 1024.0
    val mb = kb * 1024.0
    val gb = mb * 1024.0
    return when {
        bytes >= gb -> String.format(Locale.US, "%.2f GB", bytes / gb)
        bytes >= mb -> String.format(Locale.US, "%.1f MB", bytes / mb)
        bytes >= kb -> String.format(Locale.US, "%.0f KB", bytes / kb)
        else -> "$bytes B"
    }
}
