package ai.cloudless.android

import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.Conversation
import ai.cloudless.android.models.MessageRole
import org.junit.Assert.*
import org.junit.Test

class DocumentTest {
    @Test fun splitsWithoutLosingUnicodeOrExceedingBudget() {
        val text = "😃 Hello 报告 ".repeat(300)
        val parts = documentParts(text, 1200)
        assertEquals(text, parts.joinToString(""))
        assertTrue(parts.all { it.toByteArray().size <= 1200 })
    }

    @Test fun documentsStayLocalOnSendAndReplay() {
        val sent = LocalDocument("notes.txt", listOf("search the web for the budget")).message("Summarize")
        assertTrue(sent.isLocalDocument())
        assertTrue(sent.contains("search the web for the budget"))
        assertEquals("Summarize", sent.documentQuestion())
        assertEquals("notes.txt", sent.documentLabel())
        assertEquals("search the web for the budget", sent.documentExcerpt())
        val chat = Conversation(messages = listOf(
            ChatMessage(role = MessageRole.USER, content = sent),
            ChatMessage(role = MessageRole.USER, content = "Search again")
        ))
        val state = CloudlessUiState(conversations = listOf(chat), activeConversationId = chat.id)
        assertTrue(state.localDocumentChat)
        assertFalse(state.copy(activeConversationId = null).localDocumentChat)
        assertFalse("Find a document".isLocalDocument())
    }
}
