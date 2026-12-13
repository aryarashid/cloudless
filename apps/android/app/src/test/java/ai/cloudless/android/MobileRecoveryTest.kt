package ai.cloudless.android

import ai.cloudless.android.engine.ModelDownloader
import ai.cloudless.android.engine.WebSearchIntent
import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.Conversation
import ai.cloudless.android.models.MessageRole
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.storage.ChatStore
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.file.Files

class MobileRecoveryTest {
    private val model = MobileCatalog.all.first().copy(id = "fixture", sizeBytes = 6,
        sha256 = "bef57ec7f53a6d40beb640a780a639c83bc29ac8a9816f1fc6c5c6dcd93c4721")

    private fun fixtureStore(block: (ChatStore, File) -> Unit) {
        val dir = Files.createTempDirectory("cloudless-recovery").toFile()
        try { block(ChatStore(dir), dir) } finally { dir.deleteRecursively() }
    }

    private fun response(code: Int, body: String, range: String? = null, length: Long = body.length.toLong(),
                         request: (String?) -> Unit = {}): HttpURLConnection =
        object : HttpURLConnection(URL("https://model.invalid")) {
            override fun getResponseCode(): Int { request(getRequestProperty("Range")); return code }
            override fun getContentLengthLong() = length
            override fun getHeaderField(name: String?) = if (name == "Content-Range") range else null
            override fun getInputStream() = body.byteInputStream()
            override fun connect() {}
            override fun disconnect() {}
            override fun usingProxy() = false
        }

    @Test fun interruptedDownloadSurvivesRestartAndResumesValidatedRange() = fixtureStore { store, root ->
        runBlocking {
            val first = ModelDownloader(store) { response(200, "abc", length = 6) }
            assertTrue(runCatching { first.download(model, null) {} }.isFailure)
            first.clearCacheSafely()
            val usage = store.storageUsage(null)
            assertEquals(0L, usage.cacheBytes)
            assertEquals(3L, usage.downloadBytes)
            assertEquals(3L, usage.modelStorageBytes)
            val reopened = ChatStore(root)
            assertEquals("abc", reopened.partialFile(model).readText())
            val wrongRange = ModelDownloader(reopened) { response(206, "xx", "bytes 4-5/6") }
            assertTrue(runCatching { wrongRange.download(model, null) {} }.isFailure)
            assertEquals("abc", reopened.partialFile(model).readText())
            val resumed = ModelDownloader(reopened) { response(206, "def", "bytes 3-5/6") { assertEquals("bytes=3-", it) } }
            assertEquals("abcdef", resumed.download(model, null) {}.readText())
            assertFalse(reopened.partialFile(model).exists())
        }
    }

    @Test fun fullResponseReplacesPartialAndCorruptionNeverPublishes() = fixtureStore { store, _ ->
        runBlocking {
            store.partialFile(model).writeText("abc")
            val fallback = ModelDownloader(store) { response(200, "abcdef") }
            assertEquals("abcdef", fallback.download(model, null) {}.readText())
            store.partialFile(model).writeText("xxx")
            val corrupt = ModelDownloader(store) { response(206, "def", "bytes 3-5/6") }
            assertTrue(runCatching { corrupt.download(model, null) {} }.isFailure)
            assertFalse(store.partialFile(model).exists())
            assertEquals("abcdef", store.modelFile(model).readText())
            store.partialFile(model).writeText("abc")
            corrupt.discardPartial(model)
            assertFalse(store.partialFile(model).exists())
        }
    }

    @Test fun concurrentReservationsHonorCapAndPausePreservesBytes() = fixtureStore { store, _ ->
        runBlocking {
            val first = model.copy(id = "first", sizeBytes = 600L * 1024 * 1024)
            val second = model.copy(id = "second", sizeBytes = first.sizeBytes)
            val waiting = java.util.concurrent.CountDownLatch(1)
            val release = java.util.concurrent.CountDownLatch(1)
            val downloader = ModelDownloader(store) {
                object : HttpURLConnection(URL("https://model.invalid")) {
                    override fun getResponseCode() = 200
                    override fun getContentLengthLong() = -1L
                    override fun getHeaderField(name: String?) = null
                    override fun getInputStream() = object : java.io.InputStream() {
                        var remaining = 3
                        override fun read() = error("Uses buffered reads")
                        override fun read(buf: ByteArray, offset: Int, length: Int): Int {
                            if (remaining > 0) {
                                val count = minOf(remaining, length)
                                "abc".toByteArray().copyInto(buf, offset, 0, count)
                                remaining -= count
                                return count
                            }
                            waiting.countDown()
                            release.await(10, java.util.concurrent.TimeUnit.SECONDS)
                            return -1
                        }
                    }
                    override fun connect() {}
                    override fun disconnect() { release.countDown() }
                    override fun usingProxy() = false
                }
            }
            val job = launch(kotlinx.coroutines.Dispatchers.IO) { downloader.download(first, 1) {} }
            try {
                assertTrue(waiting.await(5, java.util.concurrent.TimeUnit.SECONDS))
                val failure = runCatching { downloader.download(second, 1) {} }.exceptionOrNull()
                assertTrue(failure?.message?.contains("storage limit") == true)
                job.cancel()
                job.join()
                assertEquals("abc", store.partialFile(first).readText())
                assertFalse(store.isModelInstalled(first))
            } finally {
                release.countDown()
                job.cancel()
            }
        }
    }

    @Test fun oneTimeSearchCountsVisibleCharactersAndTrimsWhitespace() {
        val query = "👍🏽".repeat(WebSearchIntent.maxQueryLength)
        assertEquals(WebSearchIntent.maxQueryLength, WebSearchIntent.queryLength("  $query  "))
        assertEquals(WebSearchIntent.maxQueryLength + 1, WebSearchIntent.queryLength(query + "a"))
        assertEquals(0, WebSearchIntent.queryLength("   "))
    }

    @Test fun failedHistoryWriteDefersPictureRemovalUntilRetry() = fixtureStore { store, root ->
        val picture = store.picturesDir.resolve("photo.png").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        val message = ChatMessage(role = MessageRole.ASSISTANT, content = "Photo", pictureFile = picture.name)
        val chats = listOf(Conversation(messages = listOf(message)))
        val destination = root.resolve("conversations.json")
        assertTrue(destination.mkdir())
        assertTrue(runCatching { store.saveConversations(emptyList(), listOf(message)) }.isFailure)
        assertTrue(picture.exists())
        val exported = JSONObject(store.exportArchive(chats).decodeToString())
        assertEquals("AQID", exported.getJSONObject("pictures").getString(picture.name))
        assertTrue(destination.delete())
        store.saveConversations(emptyList())
        assertFalse(picture.exists())
    }

    @Test fun deletingAChatKeepsPicturesStillReferencedByAnotherChat() = fixtureStore { store, _ ->
        val picture = store.picturesDir.resolve("shared.png").apply { writeBytes(byteArrayOf(1)) }
        val message = ChatMessage(role = MessageRole.ASSISTANT, content = "Photo", pictureFile = picture.name)
        store.saveConversations(listOf(Conversation(messages = listOf(message))), listOf(message))
        assertTrue(picture.exists())
    }

    @Test fun portableArchivePreservesPicturesAndRollsBackFailedImport() = fixtureStore { store, root ->
        val fixture = """{"format":"cloudless-chats","version":1,"pictures":{"example.png":"AQID"},"conversations":[{"id":"6F1C2D3E-0000-4000-8000-000000000001","title":"Shared","createdAt":1000,"updatedAt":2000,"messages":[{"id":"6F1C2D3E-0000-4000-8000-000000000002","role":"assistant","createdAt":2000,"reasoning":"","content":"Example","pictureFile":"example.png"}]}]}""".toByteArray()
        root.resolve("conversations.json").mkdir()
        assertTrue(runCatching { store.restoreArchive(fixture, emptyList()) }.isFailure)
        assertTrue(store.picturesDir.listFiles()!!.isEmpty())
        root.resolve("conversations.json").delete()
        val imported = store.restoreArchive(fixture, emptyList())
        val message = imported.single().messages.single()
        assertEquals(2000L, message.createdAtMs)
        assertArrayEquals(byteArrayOf(1,2,3), store.pictureFile(message.pictureFile!!)!!.readBytes())
        assertTrue(store.restoreArchive(fixture, store.loadConversations()).isEmpty())
        val exported = JSONObject(store.exportArchive(imported).decodeToString())
        assertEquals("AQID", exported.getJSONObject("pictures").getString(message.pictureFile))
        assertEquals("assistant", exported.getJSONArray("conversations").getJSONObject(0).getJSONArray("messages").getJSONObject(0).getString("role"))
    }

    @Test fun recommendationLabelIdentifiesSingleBestFirstDownload() {
        for (ram in listOf(4, 6, 8, 12)) {
            val labels = ai.cloudless.android.models.MobileCatalog.all.mapNotNull {
                ai.cloudless.android.models.MobileCatalog.recommendationLabel(it.id, ram)
            }
            assertEquals("Expected one primary starter for $ram GB", 1, labels.count { it == "Best first download" })
        }
        assertEquals("Best first download", ai.cloudless.android.models.MobileCatalog.recommendationLabel("qwen3.5-2b", 8))
        assertEquals("Deep reasoning", ai.cloudless.android.models.MobileCatalog.recommendationLabel("qwen3.5-4b", 8))
        assertEquals(null, ai.cloudless.android.models.MobileCatalog.recommendationLabel("qwen3.5-0.8b", 8))
        assertEquals("Smallest & fastest", ai.cloudless.android.models.MobileCatalog.recommendationLabel("qwen3.5-0.8b", 6))
        assertEquals("Best first download", ai.cloudless.android.models.MobileCatalog.recommendationLabel("qwen3.5-0.8b", 4))
    }
}
