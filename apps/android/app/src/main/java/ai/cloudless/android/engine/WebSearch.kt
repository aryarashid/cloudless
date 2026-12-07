package ai.cloudless.android.engine

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLDecoder
import java.net.URLEncoder
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.Locale

/** A source saved with its reply, so it can be opened again later. */
data class WebSource(val title: String, val url: String, val snippet: String) {
    val domain: String
        get() = runCatching { URI(url).host?.removePrefix("www.") ?: url }.getOrDefault(url)
}

/** Keep these rules in step with the iOS WebSearchIntent. */
object WebSearchIntent {
    private val explicitPattern = Regex("""\b(?:search\s+(?:the\s+)?(?:web|internet|online)|search\s+it|web\s+search|online\s+search|look\s+(?:it|this|that|them)\s+up|look\s+online|check\s+online|find\s+online|browse\s+(?:the\s+)?(?:web|internet))\b|^(?:please\s+)?(?:search\s+for|look\s+up|google)\b""", RegexOption.IGNORE_CASE)
    private val timePattern = Regex("""\b(?:today|today's|tonight|tomorrow|yesterday|this\s+(?:week|weekend|month|year|morning|afternoon|evening)|next\s+(?:week|weekend|month)|last\s+night|right\s+now|currently|latest|newest|news|headlines?|happening|weather|forecast|scores?|standings|stock\s+price|share\s+price|exchange\s+rate|election|upcoming|events?\s+(?:in|near)|open\s+now|recent(?:ly)?|20[2-9][0-9])\b""", RegexOption.IGNORE_CASE)
    private val taskPattern = Regex("""^(?:please\s+)?(?:write|draft|rewrite|translate|summari[sz]e|proofread|edit|fix|refactor|explain\s+this|convert|format)\b""", RegexOption.IGNORE_CASE)
    private val fillerWords = setOf(
        "search", "searching", "google", "look", "it", "up", "this", "that", "them", "the", "web", "internet",
        "online", "for", "a", "an", "answer", "answers", "please", "can", "could", "would", "you", "do",
        "and", "tell", "me", "again", "instead", "now", "use", "using", "on", "try", "just", "browse", "find",
        "check", "info", "information", "about", "results", "result", "of", "to", "out", "web-search", "pls"
    )
    const val maxQueryLength = 120

    fun query(prompt: String, previousUserPrompt: String? = null): String? {
        val trimmed = prompt.trim()
        if (trimmed.isEmpty() || trimmed.contains("```")) return null
        if (explicitPattern.containsMatchIn(trimmed)) {
            if (namesNoTopic(trimmed)) {
                val previous = previousUserPrompt?.trim()
                return previous?.takeIf { it.isNotEmpty() && !it.contains("```") }?.let(::shortQuery)
            }
            return shortQuery(trimmed)
        }
        if (trimmed.length > 300 || taskPattern.containsMatchIn(trimmed)) return null
        return if (timePattern.containsMatchIn(trimmed)) shortQuery(trimmed) else null
    }

    internal fun namesNoTopic(prompt: String): Boolean =
        prompt.lowercase(Locale.ROOT).split(Regex("""[^\p{L}\p{N}]+"""))
            .filter { it.isNotEmpty() }.all { it in fillerWords }

    internal fun shortQuery(text: String): String {
        var query = text.replace(Regex("""\s+"""), " ")
        val leadIns = listOf(
            """^(?:hey\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?""",
            """^please\s+""",
            """^(?:search|google|look\s+up|browse|check)\s+(?:the\s+)?(?:web|internet|online)?\s*(?:for|about)?\s*""",
            """^(?:find|look)\s+online\s+(?:for\s+)?""",
            """[,.;!?]?\s*\b(?:(?:please\s+)?(?:search|check|look)\s+(?:the\s+)?(?:web|internet|online)|web\s+search)\b(?:\s+for\s+(?:it|this|that|the\s+answer))?""",
        )
        for (lead in leadIns) query = query.replace(Regex(lead, RegexOption.IGNORE_CASE), "")
        query = query.trim { it.isWhitespace() || it in "?!., " }
        if (query.isEmpty()) query = text.trim()
        // Swift counts extended grapheme clusters as characters, including joined emoji.
        val characters = Regex("""\X""").findAll(query).take(maxQueryLength + 1).toList()
        if (characters.size <= maxQueryLength) return query
        val cut = query.substring(0, characters[maxQueryLength - 1].range.last + 1)
        return cut.lastIndexOf(' ').takeIf { it >= 0 }?.let { cut.substring(0, it) } ?: cut
    }
}

object DuckDuckGoParser {
    private fun regex(pattern: String) = Regex(pattern, RegexOption.IGNORE_CASE)
    private data class Link(val url: String, val title: String, val index: Int)
    private data class Snippet(val text: String, val index: Int)

    fun parseHTML(html: String, maxResults: Int = 6): List<WebSource> {
        val cleaned = html.replace(regex("""<div\b[^>]*class="[^"]*\bresult--ad\b[^"]*"[^>]*>[\s\S]*?(?=<div\b[^>]*class="[^"]*\bresult\b|$)"""), "")
        val links = regex("""<a\b[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)</a>""")
            .findAll(cleaned).mapNotNull { match ->
                link(match.groupValues[1], match.groupValues[2], match.range.first, "https://html.duckduckgo.com")
            }.toList()
        val snippets = regex("""<(?:a|div)\b[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)</(?:a|div)>""")
            .findAll(cleaned).map { Snippet(plainText(it.groupValues[1]), it.range.first) }.toList()
        return pair(links, snippets, maxResults)
    }

    fun parseLite(html: String, maxResults: Int = 6): List<WebSource> {
        val links = regex("""<a\b([^>]*)>([\s\S]*?)</a>""").findAll(html).mapNotNull { match ->
            val attrs = match.groupValues[1]
            if (!regex("""\bclass\s*=\s*(?:"[^"]*\bresult-link\b[^"]*"|'[^']*\bresult-link\b[^']*')""").containsMatchIn(attrs)) return@mapNotNull null
            val href = regex("""\bhref\s*=\s*(?:"([^"]+)"|'([^']+)')""").find(attrs) ?: return@mapNotNull null
            link(href.groupValues[1].ifEmpty { href.groupValues[2] }, match.groupValues[2], match.range.first, "https://lite.duckduckgo.com")
        }.toList()
        val snippets = regex("""<td\b[^>]*class=['"][^'"]*result-snippet[^'"]*['"][^>]*>([\s\S]*?)</td>""")
            .findAll(html).map { Snippet(plainText(it.groupValues[1]), it.range.first) }.toList()
        return pair(links, snippets, maxResults)
    }

    fun isBotChallenge(status: Int, html: String): Boolean =
        status in listOf(202, 403, 429) || regex("anomaly-modal|challenge-form|bots use duckduckgo").containsMatchIn(html)

    private fun link(rawHref: String, rawTitle: String, index: Int, base: String): Link? {
        val href = unwrap(rawHref, base)
        val uri = runCatching { URI(href) }.getOrNull() ?: return null
        if (uri.scheme?.lowercase(Locale.ROOT) !in listOf("http", "https")) return null
        val host = uri.host?.lowercase(Locale.ROOT) ?: return null
        if (host == "duckduckgo.com" || host.endsWith(".duckduckgo.com")) return null
        val title = plainText(rawTitle)
        return if (title.isEmpty()) null else Link(href, title, index)
    }

    private fun pair(links: List<Link>, snippets: List<Snippet>, maxResults: Int): List<WebSource> =
        links.take(maxResults.coerceIn(1, 10)).mapIndexed { i, link ->
            val next = links.getOrNull(i + 1)?.index ?: Int.MAX_VALUE
            WebSource(link.title, link.url, snippets.firstOrNull { it.index > link.index && it.index < next }?.text ?: "")
        }

    private fun unwrap(rawHref: String, base: String): String {
        var href = decodeEntities(rawHref)
        if (href.startsWith("//")) href = "https:$href"
        return runCatching {
            val uri = URI(base).resolve(href)
            val target = uri.rawQuery?.split('&')?.firstOrNull { it.substringBefore('=') == "uddg" }
                ?.substringAfter('=', "")?.let { URLDecoder.decode(it, "UTF-8") }
            target?.takeIf { it.isNotEmpty() } ?: href
        }.getOrDefault(href)
    }

    internal fun plainText(html: String): String =
        decodeEntities(html.replace(regex("<[^>]+>"), "")).replace(Regex("""\s+"""), " ").trim()

    internal fun decodeEntities(input: String): String {
        var text = input
        for ((entity, value) in listOf("&nbsp;" to " ", "&lt;" to "<", "&gt;" to ">", "&quot;" to "\"", "&#39;" to "'", "&apos;" to "'")) {
            text = text.replace(entity, value, ignoreCase = true)
        }
        text = text.replace(Regex("&#(x[0-9a-fA-F]+|[0-9]+);")) { match ->
            val code = match.groupValues[1]
            val value = if (code.startsWith("x")) code.drop(1).toIntOrNull(16) else code.toIntOrNull()
            if (value != null && Character.isValidCodePoint(value) && value !in 0xD800..0xDFFF) String(Character.toChars(value)) else ""
        }
        // Decode ampersands last, so &amp;lt; remains literal &lt;.
        return text.replace("&amp;", "&", ignoreCase = true)
    }
}

/** Stateless GETs: no app cookies or response cache, and only the short query is sent. */
class WebSearchClient internal constructor(
    private val openConnection: (URL) -> HttpURLConnection
) {
    constructor() : this({ it.openConnection() as HttpURLConnection })

    private data class Page(val results: List<WebSource>, val challenged: Boolean)

    suspend fun search(query: String, maxResults: Int = 5): List<WebSource> {
        val encoded = URLEncoder.encode(query, "UTF-8")
        val primary = fetch(URL("https://html.duckduckgo.com/html/?q=$encoded"), maxResults, DuckDuckGoParser::parseHTML)
        if (primary.results.isNotEmpty() || !primary.challenged) return primary.results
        val fallback = try {
            fetch(URL("https://lite.duckduckgo.com/lite/?q=$encoded"), maxResults, DuckDuckGoParser::parseLite)
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
            null
        }
        currentCoroutineContext().ensureActive()
        if (fallback != null && fallback.results.isNotEmpty()) return fallback.results
        throw IllegalStateException("The search service is busy. Try again in a moment.")
    }

    private suspend fun fetch(url: URL, maxResults: Int, parser: (String, Int) -> List<WebSource>): Page =
        withContext(Dispatchers.IO) {
            currentCoroutineContext().ensureActive()
            val connection = openConnection(url).apply {
                requestMethod = "GET"
                connectTimeout = 8_000
                readTimeout = 8_000
                useCaches = false
                setRequestProperty("User-Agent", "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36")
                setRequestProperty("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8")
                setRequestProperty("Accept-Language", "en-US,en;q=0.9")
            }
            try {
                withCancellableClose(closeOnCancel = { connection.disconnect() }) {
                    val status = connection.responseCode
                    val input = if (status >= 400) connection.errorStream else connection.inputStream
                    val body = ByteArrayOutputStream()
                    input?.use {
                        val buffer = ByteArray(8192)
                        while (body.size() < MAX_HTML_BYTES) {
                            currentCoroutineContext().ensureActive()
                            val count = it.read(buffer, 0, minOf(buffer.size, MAX_HTML_BYTES - body.size()))
                            if (count <= 0) break
                            body.write(buffer, 0, count)
                        }
                    }
                    val html = body.toString("UTF-8")
                    val results = parser(html, maxResults)
                    when {
                        status in listOf(202, 403, 429) -> Page(results, results.isEmpty())
                        status !in 200..299 -> throw IllegalStateException("Web search failed with HTTP $status.")
                        else -> Page(results, results.isEmpty() && DuckDuckGoParser.isBotChallenge(status, html))
                    }
                }
            } finally {
                connection.disconnect()
            }
        }

    private companion object {
        const val MAX_HTML_BYTES = 2 * 1024 * 1024
    }
}

object WebSearchPrompt {
    fun todayLine(now: LocalDate = LocalDate.now(), locale: Locale = Locale.US): String =
        "Today is ${now.format(DateTimeFormatter.ofPattern("EEEE, MMMM d, yyyy", locale))}."

    fun resultsBlock(query: String, sources: List<WebSource>, byteBudget: Int): String {
        val header = "Web search results for \"$query\":"
        val entries = sources.mapIndexed { index, source ->
            "[${index + 1}] ${source.title} (${source.domain})" + if (source.snippet.isEmpty()) "" else "\n${source.snippet}"
        }.toMutableList()
        fun render(items: List<String>) = (listOf(header) + items).joinToString("\n\n")
        while (entries.size > 1 && render(entries).toByteArray(Charsets.UTF_8).size > byteBudget) entries.removeAt(entries.lastIndex)
        var text = render(entries)
        if (text.toByteArray(Charsets.UTF_8).size > byteBudget && entries.isNotEmpty()) {
            val last = entries.removeAt(entries.lastIndex)
            val available = byteBudget - render(entries + "…").toByteArray(Charsets.UTF_8).size
            val prefix = StringBuilder()
            var bytes = 0
            for (character in Regex("""\X""").findAll(last)) {
                val size = character.value.toByteArray(Charsets.UTF_8).size
                if (bytes + size > available) break
                prefix.append(character.value)
                bytes += size
            }
            text = render(entries + (prefix.toString() + "…"))
        }
        return text
    }

    fun byteBudget(contextTokens: Int): Int = maxOf(600, contextTokens - 1024)
}
