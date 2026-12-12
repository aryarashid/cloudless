package ai.cloudless.android.engine

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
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
    /** Words that ask to keep this question off the web. They win over every other rule. */
    private val refusalPattern = Regex("""\b(?:don['’]?t|do\s+not|never|no\s+need\s+to|without)\s+(?:\w+\s+){0,2}?(?:search|google|look\s+(?:\w+\s+)?up|brows|go\s+online|use\s+the\s+(?:web|internet))|\b(?:stay\s+offline|keep\s+(?:it|this)\s+offline|offline\s+only|no\s+(?:web|internet|online)\s+search(?:es|ing)?)\b""", RegexOption.IGNORE_CASE)
    private val timePattern = Regex("""\b(?:today|today's|tonight|tomorrow|yesterday|this\s+(?:week|weekend|month|year|morning|afternoon|evening)|next\s+(?:week|weekend|month)|last\s+night|right\s+now|currently|latest|newest|news|headlines?|happening|weather|forecast|scores?|standings|stock\s+price|share\s+price|exchange\s+rate|election|upcoming|events?\s+(?:in|near)|open\s+now|recent(?:ly)?|20[2-9][0-9])\b""", RegexOption.IGNORE_CASE)
    private val taskPattern = Regex("""^(?:(?:hey\s+)?(?:can|could|would|will)\s+you\s+)?(?:please\s+)?(?:write|draft|rewrite|translate|summari[sz]e|proofread|edit|fix|refactor|explain\s+this|convert|format|remind(?:\s+me)?|(?:set|add|create|schedule)\s+(?:(?:me|us)\s+)?(?:a\s+)?reminder|remember\s+(?:to|that))\b""", RegexOption.IGNORE_CASE)
    private val fillerWords = setOf(
        "search", "searching", "google", "look", "it", "up", "this", "that", "them", "the", "web", "internet",
        "online", "for", "a", "an", "answer", "answers", "please", "can", "could", "would", "you", "do",
        "and", "tell", "me", "again", "instead", "now", "use", "using", "on", "try", "just", "browse", "find",
        "check", "info", "information", "about", "results", "result", "of", "to", "out", "web-search", "pls"
    )
    const val maxQueryLength = 120
    private val grapheme = Regex("""\X""")
    internal fun queryLength(text: String): Int = grapheme.findAll(text.trim()).count()

    fun query(prompt: String, previousUserPrompt: String? = null): String? {
        val trimmed = prompt.trim()
        if (trimmed.isEmpty() || trimmed.contains("```") || refusalPattern.containsMatchIn(trimmed)) return null
        // Long text is pasted material, and a writing task is about the text it was given. Neither is
        // searched, even when the text itself says "search the web".
        if (trimmed.length > 300 || taskPattern.containsMatchIn(trimmed)) return null
        if (explicitPattern.containsMatchIn(trimmed)) {
            if (namesNoTopic(trimmed)) {
                val previous = previousUserPrompt?.trim()
                return previous?.takeIf { it.isNotEmpty() && it.length <= 300 && !it.contains("```") && !taskPattern.containsMatchIn(it) && !refusalPattern.containsMatchIn(it) }?.let(::shortQuery)
            }
            return shortQuery(trimmed)
        }
        return if (timePattern.containsMatchIn(trimmed)) shortQuery(trimmed) else null
    }

    /**
     * The last earlier prompt that names a topic, so "search again" after "search the web for the answer"
     * still searches for the question before both.
     */
    fun lastTopic(userPrompts: List<String>): String? = userPrompts.lastOrNull { !namesNoTopic(it) }

    internal fun namesNoTopic(prompt: String): Boolean =
        prompt.lowercase(Locale.ROOT).split(Regex("""[^\p{L}\p{N}]+"""))
            .filter { it.isNotEmpty() }.all { it in fillerWords }

    internal fun shortQuery(text: String): String {
        var query = text.replace(Regex("""\s+"""), " ")
        val leadIns = listOf(
            """^(?:hey\s+)?(?:can|could|would)\s+you\s+(?:please\s+)?""",
            """^please\s+""",
            """^(?:search|google|look\s+up|browse|check)\s+(?:the\s+)?(?:(?:web|internet|online)\b\s*)?(?:(?:for|about)\b\s*)?""",
            """^(?:find|look)\s+online\s+(?:for\s+)?""",
            """[,.;!?]?\s*\b(?:(?:please\s+)?(?:search|check|look)\s+(?:the\s+)?(?:web|internet|online)|web\s+search)\b(?:\s+for\s+(?:it|this|that|the\s+answer))?""",
        )
        for (lead in leadIns) query = query.replace(Regex(lead, RegexOption.IGNORE_CASE), "")
        query = query.trim { it.isWhitespace() || it in "?!., " }
        if (query.isEmpty()) query = text.trim()
        // Swift counts extended grapheme clusters as characters, including joined emoji.
        val characters = grapheme.findAll(query).take(maxQueryLength + 1).toList()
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
        for ((entity, value) in listOf(
            "&nbsp;" to " ", "&lt;" to "<", "&gt;" to ">", "&quot;" to "\"", "&#39;" to "'", "&apos;" to "'",
            "&middot;" to "·", "&mdash;" to "—", "&ndash;" to "–", "&rsquo;" to "’",
            "&lsquo;" to "‘", "&ldquo;" to "“", "&rdquo;" to "”", "&hellip;" to "…",
        )) {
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

    /**
     * Reads the text of the first [maxPages] results that are ordinary pages, side by side.
     * A page that is slow, large or not HTML is skipped, so the answer never waits long on one site.
     * Returns the readable lines of each page, by URL.
     */
    suspend fun readPages(sources: List<WebSource>, maxPages: Int = 2): Map<String, List<String>> = coroutineScope {
        // One page per site: two listings from the same site mostly repeat each other.
        val domains = mutableSetOf<String>()
        val picked = sources.filter { PageReader.isReadable(it.url) && domains.add(it.domain) }.take(maxPages)
        picked.map { source ->
            async {
                val lines = try {
                    withTimeoutOrNull(PAGE_TIMEOUT_MS) { readPage(URL(source.url)) }
                } catch (e: CancellationException) {
                    throw e
                } catch (_: Exception) {
                    null
                } catch (_: StackOverflowError) {
                    null
                }
                if (lines.isNullOrEmpty()) null else source.url to lines
            }
        }.awaitAll().filterNotNull().toMap()
    }

    private suspend fun readPage(url: URL): List<String>? = withContext(Dispatchers.IO) {
        val connection = openConnection(url).apply {
            requestMethod = "GET"
            connectTimeout = PAGE_TIMEOUT_MS.toInt()
            readTimeout = PAGE_TIMEOUT_MS.toInt()
            useCaches = false
            setRequestProperty("User-Agent", USER_AGENT)
            setRequestProperty("Accept", "text/html,application/xhtml+xml;q=0.9")
            setRequestProperty("Accept-Language", "en-US,en;q=0.9")
        }
        try {
            withCancellableClose(closeOnCancel = { connection.disconnect() }) {
                val status = connection.responseCode
                val type = connection.contentType ?: "text/html"
                if (status !in 200..299 || !type.lowercase(Locale.ROOT).contains("html")) return@withCancellableClose null
                val html = readCapped(connection.inputStream, MAX_PAGE_BYTES)
                PageReader.readableLines(html)
            }
        } finally {
            connection.disconnect()
        }
    }

    private suspend fun readCapped(input: java.io.InputStream?, limit: Int): String {
        val body = ByteArrayOutputStream()
        input?.use {
            val buffer = ByteArray(8192)
            while (body.size() < limit) {
                currentCoroutineContext().ensureActive()
                val count = it.read(buffer, 0, minOf(buffer.size, limit - body.size()))
                if (count <= 0) break
                body.write(buffer, 0, count)
            }
        }
        return body.toString("UTF-8")
    }

    private suspend fun fetch(url: URL, maxResults: Int, parser: (String, Int) -> List<WebSource>): Page =
        withContext(Dispatchers.IO) {
            currentCoroutineContext().ensureActive()
            val connection = openConnection(url).apply {
                requestMethod = "GET"
                connectTimeout = 8_000
                readTimeout = 8_000
                useCaches = false
                setRequestProperty("User-Agent", USER_AGENT)
                setRequestProperty("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8")
                setRequestProperty("Accept-Language", "en-US,en;q=0.9")
            }
            try {
                withCancellableClose(closeOnCancel = { connection.disconnect() }) {
                    val status = connection.responseCode
                    val input = if (status >= 400) connection.errorStream else connection.inputStream
                    val html = readCapped(input, MAX_HTML_BYTES)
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
        const val MAX_PAGE_BYTES = 1024 * 1024
        const val PAGE_TIMEOUT_MS = 6_000L
        const val USER_AGENT = "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
    }
}

/** Turns a result page into short lines of readable text. Keep in step with the iOS PageReader. */
object PageReader {
    private val skippedHosts = listOf(
        "youtube.com", "youtu.be", "reddit.com", "x.com", "twitter.com", "facebook.com",
        "instagram.com", "tiktok.com", "pinterest.com", "linkedin.com",
    )
    private val fileExtensions = setOf("pdf", "zip", "gz", "dmg", "exe", "png", "jpg", "jpeg", "gif", "webp", "svg", "mp4", "mov", "mp3", "wav")
    private val mainPattern = Regex("""(?is)<main\b.*?</main\s*>""")
    private val cleanups = listOf(
        Regex("""(?is)<(script|style|noscript|svg|nav|footer|header|form|iframe|template|button|select|label)\b.*?</\1\s*>""") to " ",
        Regex("""(?s)<!--.*?-->""") to " ",
        Regex("""(?i)<(br|/p|/div|/li|/h[1-6]|/tr|/td|/section|/article|/a)\b[^>]*>""") to "\n",
        Regex("""<[^>]+>""") to " ",
    )
    private val noise = Regex("""(?i)^(?:save this|share this|sign in|log in|sign up|subscribe|accept|cookie|we use cookies|your version of internet explorer|skip to|menu|search|follow us|privacy policy|terms of)""")
    private val spaces = Regex("""\s+""")

    /** True for an http(s) page on a site that serves readable HTML, not a file or a social feed. */
    fun isReadable(rawUrl: String): Boolean {
        val uri = runCatching { URI(rawUrl) }.getOrNull() ?: return false
        if (uri.scheme?.lowercase(Locale.ROOT) !in listOf("http", "https")) return false
        val host = uri.host?.lowercase(Locale.ROOT)?.removePrefix("www.") ?: return false
        if (skippedHosts.any { host == it || host.endsWith(".$it") }) return false
        val extension = (uri.path ?: "").substringAfterLast('/').substringAfterLast('.', "").lowercase(Locale.ROOT)
        return extension !in fileExtensions
    }

    /**
     * Lines that read as text: scripts, styles, menus and footers removed, each line said once,
     * and share, save, cookie and sign-in prompts left out.
     */
    fun readableLines(html: String, maxLines: Int = 80): List<String> {
        // A page that marks its main content is read from there, past the menus and filters.
        var text = mainPattern.find(html)?.value ?: html
        for ((pattern, replacement) in cleanups) text = text.replace(pattern, replacement)
        text = DuckDuckGoParser.decodeEntities(text)
        val seen = mutableSetOf<String>()
        val lines = mutableListOf<String>()
        for (raw in text.split('\n')) {
            val line = raw.replace(spaces, " ").trim()
            // Fewer than three words is a label or a button, not something to read.
            if (line.length < 12 || line.length > 400 || line.split(' ').size < 3) continue
            if (noise.containsMatchIn(line) || !seen.add(line.lowercase(Locale.ROOT))) continue
            lines.add(line)
            if (lines.size >= maxLines) break
        }
        return lines
    }
}

object WebSearchPrompt {
    fun todayLine(now: LocalDate = LocalDate.now(), locale: Locale = Locale.US): String =
        "Today is ${now.format(DateTimeFormatter.ofPattern("EEEE, MMMM d, yyyy", locale))}."

    /**
     * The results block, cut to [byteBudget] UTF-8 bytes. Titles and snippets come first, dropping whole
     * results from the end and then shortening the last snippet if even they do not fit. Whatever room is
     * left is shared between the pages that were read, as whole lines in page order.
     */
    fun resultsBlock(query: String, sources: List<WebSource>, pages: Map<String, List<String>> = emptyMap(), byteBudget: Int): String {
        val header = "Web search results for \"$query\":"
        val entries = sources.mapIndexed { index, source ->
            "[${index + 1}] ${source.title} (${source.domain})" + if (source.snippet.isEmpty()) "" else "\n${source.snippet}"
        }.toMutableList()
        fun render(items: List<String>) = (listOf(header) + items).joinToString("\n\n")
        fun bytes(text: String) = text.toByteArray(Charsets.UTF_8).size
        while (entries.size > 1 && bytes(render(entries)) > byteBudget) entries.removeAt(entries.lastIndex)
        if (bytes(render(entries)) > byteBudget && entries.isNotEmpty()) {
            val last = entries.removeAt(entries.lastIndex)
            val available = byteBudget - bytes(render(entries + "…"))
            val prefix = StringBuilder()
            var used = 0
            for (character in Regex("""\X""").findAll(last)) {
                val size = bytes(character.value)
                if (used + size > available) break
                prefix.append(character.value)
                used += size
            }
            return render(entries + (prefix.toString() + "…"))
        }

        val readIndexes = entries.indices.filter { !pages[sources[it].url].isNullOrEmpty() }
        if (readIndexes.isEmpty()) return render(entries)
        val lead = "\nFrom the page:"
        val room = byteBudget - bytes(render(entries))
        val share = room / readIndexes.size - bytes(lead)
        if (share < 80) return render(entries)
        for (index in readIndexes) {
            var used = 0
            val kept = mutableListOf<String>()
            for (line in pages[sources[index].url].orEmpty()) {
                val cost = bytes(line) + 1
                if (used + cost > share) break
                kept.add(line)
                used += cost
            }
            if (kept.isNotEmpty()) entries[index] += lead + "\n" + kept.joinToString("\n")
        }
        return render(entries)
    }

    /**
     * Room for results in the prompt, in UTF-8 bytes: two bytes for each token of context left
     * after the reply's 1024. clipInferenceTurns allows three, so the question and some history still fit.
     */
    fun byteBudget(contextTokens: Int): Int = maxOf(600, (contextTokens - 1024) * 2)
}
