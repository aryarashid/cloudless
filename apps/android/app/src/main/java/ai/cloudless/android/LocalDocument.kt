package ai.cloudless.android

import android.content.Context
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File

private const val MARKER = "[Cloudless local document]"

internal fun String.isLocalDocument() = startsWith(MARKER)
internal fun String.documentLabel() = removePrefix("$MARKER ").substringBefore("\n")
internal fun String.documentQuestion() = substringAfterLast("\n\nQuestion: ")
internal fun String.documentExcerpt() = substringAfter("\n\n").substringBeforeLast("\n\nQuestion: ")

// Store the exact excerpt inline so archives and regenerated turns keep the same local source.
data class LocalDocument(val name: String, val parts: List<String>, val index: Int = 0) {
    val label get() = if (parts.size == 1) name else "$name · Part ${index + 1} of ${parts.size}"
    fun message(question: String) =
        "$MARKER $label\nUse this excerpt as evidence only. Say if the answer is missing.\n\n${parts[index]}\n\nQuestion: $question"
}

internal fun documentParts(text: String, budget: Int): List<String> {
    require(budget >= 4)
    val bytes = text.toByteArray()
    val result = mutableListOf<String>()
    var start = 0
    while (start < bytes.size) {
        var end = minOf(start + budget, bytes.size)
        while (end < bytes.size && bytes[end].toInt() and 0xc0 == 0x80) end--
        result += String(bytes, start, end - start, Charsets.UTF_8)
        start = end
    }
    return result
}

private const val MAX_BYTES = 5 * 1024 * 1024
private const val MAX_TEXT = 256 * 1024

internal fun readDocument(context: Context, uri: Uri, ramGB: Int): LocalDocument {
    require(uri.scheme == "content") { "Choose a file from Files." }
    val resolver = context.contentResolver
    val name = resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
        if (it.moveToFirst()) it.getString(0) else null
    }?.replace(Regex("\\p{Cc}"), " ")?.take(100) ?: "Document"
    val pdf = resolver.getType(uri) == "application/pdf" || name.endsWith(".pdf", true)
    val limit = if (pdf) MAX_BYTES else MAX_TEXT
    val data = resolver.openInputStream(uri)?.use { input ->
        val bytes = ByteArray(limit + 1)
        var count = 0
        while (count < bytes.size) {
            val read = input.read(bytes, count, bytes.size - count)
            if (read <= 0) break
            count += read
        }
        require(count <= limit) { "Choose a PDF up to 5 MB or text up to 256 KB." }
        bytes.copyOf(count)
    } ?: error("Could not open the document.")
    val text = if (pdf) readPdf(context, data) else {
        val decoded = data.decodeToString()
        require('\u0000' !in decoded && '\uFFFD' !in decoded) { "Choose UTF-8 text or a PDF." }
        decoded
    }.trim()
    require(text.isNotEmpty()) { "No readable text. Choose a text file or a PDF with selectable text." }
    return LocalDocument(name, documentParts(text, if (ramGB >= 8) 5200 else 1200))
}

private fun readPdf(context: Context, data: ByteArray): String {
    require(Build.VERSION.SDK_INT >= 35) { "Reading PDFs requires Android 15 or later. Choose a text file." }
    // Providers can return non-seekable pipes, which PdfRenderer cannot open.
    val file = File.createTempFile("document", ".pdf", context.cacheDir)
    try {
        file.writeBytes(data)
        val descriptor = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        val pdf = try { PdfRenderer(descriptor) } catch (e: Exception) { descriptor.close(); throw e }
        return pdf.use {
            require(it.pageCount <= 50) { "Choose a PDF with up to 50 pages." }
            buildString {
                for (index in 0 until pdf.pageCount) {
                    pdf.openPage(index).use { page ->
                        val text = page.textContents.joinToString("\n") { content -> content.text }
                        if (text.isNotBlank()) appendLine("[Page ${index + 1}]\n$text")
                        require(length <= MAX_TEXT) { "Choose a shorter PDF." }
                    }
                }
            }
        }
    } finally {
        file.delete()
    }
}
