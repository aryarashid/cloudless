package ai.cloudless.android.ui

import ai.cloudless.android.LocalDocument
import ai.cloudless.android.isLocalDocument
import ai.cloudless.android.documentLabel
import ai.cloudless.android.documentExcerpt
import ai.cloudless.android.documentQuestion
import ai.cloudless.android.readDocument
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.VolumeUp
import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.material.icons.outlined.Download
import androidx.compose.runtime.produceState
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import ai.cloudless.android.PictureWork
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.collectIsDraggedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.cloudless.android.CloudlessUiState
import ai.cloudless.android.CloudlessViewModel
import ai.cloudless.android.engine.DownloadPhase
import ai.cloudless.android.engine.WebSearchIntent
import ai.cloudless.android.engine.WebSource
import ai.cloudless.android.models.ChatMessage
import ai.cloudless.android.models.formatBytes
import ai.cloudless.android.models.CloudlessChartParser
import ai.cloudless.android.models.Conversation
import ai.cloudless.android.models.MessageRole
import ai.cloudless.android.models.MessageSegment
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.models.ModelSelection
import kotlinx.coroutines.launch
import kotlin.math.roundToInt

private data class StarterPrompt(val title: String, val detail: String, val prompt: String)

private val STARTER_PROMPTS = listOf(
    StarterPrompt(
        "Chart quarterly output",
        "Native chart from Q1 to Q4 data",
        "Plot these quarterly figures as a cloudless-chart line chart with a short title and one-line takeaway: Solar (GW): Q1 82, Q2 104, Q3 118, Q4 146; Wind (GW): Q1 24, Q2 29, Q3 31, Q4 38."
    ),
    StarterPrompt(
        "Summarize meeting notes",
        "Decisions and action items",
        "Help me turn raw meeting notes into three crisp sections: Decisions, Action Items, and Open Questions."
    ),
    StarterPrompt(
        "Draft a concise note",
        "Plain prose without filler",
        "Draft a short, direct thank-you note to a teammate who stayed late to fix a release blocker."
    ),
    StarterPrompt(
        "Explain how local AI works",
        "Clear three-paragraph guide",
        "Explain how local AI models run offline on a phone in three concise paragraphs."
    )
)

@Composable
fun ChatScreen(
    state: CloudlessUiState,
    vm: CloudlessViewModel
) {
    val palette = LocalCloudlessPalette.current
    val drawerState = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()

    // Back closes the open chat list. Without this it would leave the app.
    BackHandler(enabled = drawerState.isOpen) { scope.launch { drawerState.close() } }

    ModalNavigationDrawer(
        drawerState = drawerState,
        drawerContent = {
            HistoryDrawer(
                state = state,
                vm = vm,
                onClose = { scope.launch { drawerState.close() } }
            )
        }
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(palette.canvas)
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
        ) {
            TopBar(
                title = state.activeConversation?.title ?: "Cloudless",
                onOpenHistory = { scope.launch { drawerState.open() } },
                onNewChat = { vm.newChat() },
                onOpenSettings = { vm.setShowSettings(true) }
            )
            HorizontalDivider(color = palette.hairline)

            Box(modifier = Modifier.weight(1f).fillMaxWidth()) {
                val conv = state.activeConversation
                if (conv != null && conv.messages.isNotEmpty()) {
                    ConversationTimeline(
                        conv,
                        state.isGenerating,
                        state.searchingMessageId,
                        pictureWork = state.pictureWork,
                        pictureFor = { vm.pictureFile(it) },
                        onSavePicture = { vm.savePictureToPhotos(it) },
                        readingId = state.readingId,
                        onRead = { if (it.id == state.readingId) vm.stopSpeech() else vm.readReply(it) },
                        onRegenerate = { vm.regenerateLastReply() }
                    )
                } else {
                    EmptyState(state, vm)
                }
            }

            if (state.historySaveFailed) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp)
                        .semantics { liveRegion = LiveRegionMode.Polite },
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    Text("Chats not saved. Free up space and retry, or export your chats in Settings.",
                        modifier = Modifier.weight(1f), fontSize = 13.sp, color = palette.inkPrimary)
                    TextButton(onClick = vm::retryHistorySave) { Text("Retry") }
                    TextButton(onClick = { vm.setShowSettings(true) }) { Text("Settings") }
                }
            }

            if (!state.activeError.isNullOrBlank()) {
                Surface(color = palette.surface, modifier = Modifier.fillMaxWidth()) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 10.dp)
                    ) {
                        Text(
                            state.activeError,
                            fontSize = 12.sp,
                            color = palette.inkPrimary,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(onClick = { vm.dismissError() }) {
                            Text("Dismiss", fontSize = 12.sp, color = palette.inkSecondary)
                        }
                    }
                }
            }

            ComposerBar(state, vm)
        }
    }

    if (state.showSettings) {
        SettingsSheet(state = state, vm = vm, onDismiss = { vm.setShowSettings(false) })
    }
}

@Composable
private fun TopBar(
    title: String,
    onOpenHistory: () -> Unit,
    onNewChat: () -> Unit,
    onOpenSettings: () -> Unit
) {
    val palette = LocalCloudlessPalette.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier
            .fillMaxWidth()
            .height(54.dp)
            .padding(horizontal = 8.dp)
    ) {
        IconButton(onClick = onOpenHistory) {
            Icon(Icons.Outlined.Menu, contentDescription = "Conversations", tint = palette.inkPrimary)
        }
        Spacer(Modifier.width(4.dp))
        BrandMark(size = 18.dp)
        Spacer(Modifier.width(8.dp))
        Text(
            text = title,
            fontSize = 16.sp,
            fontWeight = FontWeight.SemiBold,
            color = palette.inkPrimary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f)
        )
        IconButton(onClick = onNewChat) {
            Icon(Icons.Outlined.EditNote, contentDescription = "New chat", tint = palette.inkPrimary)
        }
        IconButton(onClick = onOpenSettings) {
            Icon(Icons.Outlined.Tune, contentDescription = "Settings", tint = palette.inkPrimary)
        }
    }
}

@Composable
private fun EmptyState(state: CloudlessUiState, vm: CloudlessViewModel) {
    val palette = LocalCloudlessPalette.current
    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 26.dp),
        verticalArrangement = Arrangement.spacedBy(22.dp)
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                BrandMark(size = 26.dp)
                Text(
                    "New conversation",
                    fontSize = 24.sp,
                    fontWeight = FontWeight.SemiBold,
                    color = palette.inkPrimary,
                    modifier = Modifier.semantics { heading() }
                )
            }
            Text(state.statusCaption, fontSize = 14.sp, color = palette.inkSecondary)
        }

        if (!state.isReadyToChat) {
            SetupCard(state, vm)
        }

        Column {
            HorizontalDivider(color = palette.hairline)
            STARTER_PROMPTS.forEachIndexed { idx, item ->
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { vm.sendPrompt(item.prompt) }
                        .padding(vertical = 14.dp)
                ) {
                    Text(
                        item.title,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium,
                        color = palette.inkPrimary,
                        modifier = Modifier.weight(1f)
                    )
                    Spacer(Modifier.width(12.dp))
                    Text(
                        item.detail,
                        fontSize = 12.sp,
                        color = palette.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
                if (idx < STARTER_PROMPTS.lastIndex) {
                    HorizontalDivider(color = palette.hairline)
                }
            }
            HorizontalDivider(color = palette.hairline)
        }
    }
}

@Composable
private fun SetupCard(state: CloudlessUiState, vm: CloudlessViewModel) {
    val palette = LocalCloudlessPalette.current
    val starter = MobileCatalog.defaultStarterModel(state.deviceRamGB)
    val progress = state.activeDownloads[starter.id]
    val err = state.downloadErrors[starter.id]

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.hairline),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    RoleGlyph(role = starter.role, size = 14.dp)
                    Text("Recommended for this device", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = palette.inkSecondary)
                }
                Text("${state.deviceRamGB} GB RAM", fontSize = 11.sp, color = palette.inkMuted)
            }

            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("${starter.displayName} (${starter.parameterLabel})", fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = palette.inkPrimary)
                Text("${starter.formattedSize} download. Runs locally on this device.", fontSize = 12.sp, color = palette.inkSecondary)
            }

            if (progress != null) {
                LinearProgressIndicator(
                    progress = { progress.fraction },
                    color = palette.accent,
                    trackColor = palette.surfaceElevated,
                    modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(3.dp))
                )
                Row(horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically,
                    modifier = Modifier.fillMaxWidth()) {
                    val label = if (progress.phase == DownloadPhase.VERIFYING) "Verifying download..." else "${(progress.fraction * 100).toInt()}% downloaded"
                    Text(label, fontSize = 11.sp, color = palette.inkSecondary)
                    TextButton(onClick = { vm.cancelDownload(starter) }) { Text("Pause") }
                }
            } else {
                state.pausedDownloads[starter.id]?.let { bytes ->
                    Text("${formatBytes(bytes)} saved, ${formatBytes((starter.sizeBytes - bytes).coerceAtLeast(0L))} left",
                        fontSize = 12.sp, color = palette.inkSecondary)
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                    Button(
                        onClick = { vm.startDownload(starter) },
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = palette.inkPrimary, contentColor = palette.canvas),
                        modifier = Modifier.weight(1f)
                    ) {
                        Text(if (state.pausedDownloads.containsKey(starter.id)) "Resume ${starter.shortName}" else "Download ${starter.shortName}", fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    }
                    OutlinedButton(
                        onClick = { vm.setShowSettings(true) },
                        shape = RoundedCornerShape(10.dp),
                        border = BorderStroke(1.dp, palette.hairline)
                    ) {
                        Text("All models", fontSize = 14.sp, color = palette.inkPrimary)
                    }
                }
            }

            if (!err.isNullOrBlank()) {
                Text(err, fontSize = 12.sp, color = androidx.compose.ui.graphics.Color(0xFFDC2626))
            }
        }
    }
}

internal enum class TimelineScroll { STAY, SHOW_LAST_MESSAGE, FOLLOW_END }

/**
 * What the chat list does when the conversation changes. A new last message is brought into view.
 * While a reply grows, the list keeps its end in view only for a reader who has not scrolled away,
 * and it never moves under a finger.
 */
internal fun timelineScrollFor(isNewLastMessage: Boolean, followingEnd: Boolean, userDragging: Boolean): TimelineScroll = when {
    isNewLastMessage -> TimelineScroll.SHOW_LAST_MESSAGE
    followingEnd && !userDragging -> TimelineScroll.FOLLOW_END
    else -> TimelineScroll.STAY
}

/** An offset past the end of any message. The list stops at its end, so this shows the newest text. */
internal const val PAST_MESSAGE_END = 1_000_000

/**
 * How far into a newly shown last message the list scrolls. A reply is read from its top.
 * A question is shown to its end, where "No reply was saved." sits, so a question taller
 * than the list does not leave that line out of view.
 */
internal fun lastMessageScrollOffset(role: MessageRole): Int =
    if (role == MessageRole.USER) PAST_MESSAGE_END else 0

@Composable
private fun ConversationTimeline(
    conversation: Conversation,
    isGenerating: Boolean,
    searchingMessageId: String?,
    pictureWork: PictureWork?,
    pictureFor: (ChatMessage) -> File?,
    onSavePicture: suspend (ChatMessage) -> Boolean,
    readingId: String?,
    onRead: (ChatMessage) -> Unit,
    onRegenerate: () -> Unit
) {
    val listState = rememberLazyListState()
    val context = LocalContext.current
    val animationsOff = remember(context) {
        runCatching {
            android.provider.Settings.Global.getFloat(
                context.contentResolver,
                android.provider.Settings.Global.ANIMATOR_DURATION_SCALE,
                1f
            ) == 0f
        }.getOrDefault(false)
    }
    val lastMessage = conversation.messages.lastOrNull()
    // True until the user scrolls away from the end. Set from their own scrolls, so text that
    // arrives between two of them cannot change it.
    var followEnd by remember { mutableStateOf(true) }
    var shownLastId by remember { mutableStateOf<String?>(null) }
    val dragged = listState.interactionSource.collectIsDraggedAsState()
    val userScrollWatcher = remember(listState) {
        object : NestedScrollConnection {
            // Reached by drags and flings, not by the scrolls made in the effect below.
            override fun onPostScroll(consumed: Offset, available: Offset, source: NestedScrollSource): Offset {
                followEnd = !listState.canScrollForward
                return Offset.Zero
            }
        }
    }
    LaunchedEffect(conversation.messages.size, lastMessage?.id, lastMessage?.content?.length, lastMessage?.pictureFile, isGenerating) {
        if (lastMessage == null) return@LaunchedEffect
        val isNewLastMessage = lastMessage.id != shownLastId
        shownLastId = lastMessage.id
        when (timelineScrollFor(isNewLastMessage, followEnd, dragged.value)) {
            TimelineScroll.SHOW_LAST_MESSAGE -> {
                followEnd = true
                if (animationsOff) {
                    listState.scrollToItem(conversation.messages.lastIndex, lastMessageScrollOffset(lastMessage.role))
                } else {
                    listState.animateScrollToItem(conversation.messages.lastIndex, lastMessageScrollOffset(lastMessage.role))
                }
            }
            TimelineScroll.FOLLOW_END -> listState.scrollToItem(conversation.messages.lastIndex, PAST_MESSAGE_END)
            TimelineScroll.STAY -> Unit
        }
    }

    LazyColumn(
        state = listState,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
        modifier = Modifier.fillMaxSize().nestedScroll(userScrollWatcher)
    ) {
        val tryAgain = offersTryAgain(conversation.messages, isGenerating)
        items(conversation.messages, key = { it.id }) { msg ->
            val isLast = msg.id == conversation.messages.lastOrNull()?.id
            MessageRow(
                message = msg,
                isLastAssistant = isLast && msg.role == MessageRole.ASSISTANT,
                isStreaming = isGenerating && isLast,
                isSearching = searchingMessageId == msg.id,
                pictureWork = pictureWork?.takeIf { it.messageId == msg.id },
                picture = if (msg.pictureFile != null) pictureFor(msg) else null,
                onSavePicture = onSavePicture,
                readingId = readingId, onRead = onRead,
                showsTryAgain = tryAgain && isLast,
                onRegenerate = onRegenerate
            )
        }
    }
}

@Composable
private fun MessageRow(
    message: ChatMessage,
    isLastAssistant: Boolean,
    isStreaming: Boolean,
    isSearching: Boolean,
    pictureWork: PictureWork?,
    picture: File?,
    onSavePicture: suspend (ChatMessage) -> Boolean,
    readingId: String?,
    onRead: (ChatMessage) -> Unit,
    showsTryAgain: Boolean,
    onRegenerate: () -> Unit
) {
    val palette = LocalCloudlessPalette.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    var saveNote by remember(message.id) { mutableStateOf<String?>(null) }
    var showThinking by remember(message.id) { mutableStateOf(false) }

    if (message.role == MessageRole.USER) {
        // The line is part of the question's row, and opening the chat scrolls to the end of that row,
        // so the line is in view even under a question taller than the list.
        Column(verticalArrangement = Arrangement.spacedBy(12.dp), modifier = Modifier.fillMaxWidth()) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                Surface(
                    shape = RoundedCornerShape(16.dp),
                    color = palette.userBubble,
                    modifier = Modifier.padding(start = 44.dp)
                ) {
                    Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                        val content = message.content
                        val document = content.isLocalDocument() && content.contains("\n\nQuestion: ")
                        if (document) {
                            var expanded by remember(message.id) { mutableStateOf(false) }
                            TextButton(onClick = { expanded = !expanded }) {
                                Icon(if (expanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                                    if (expanded) "Hide excerpt" else "Show excerpt")
                                Text(content.documentLabel(), maxLines = 2, overflow = TextOverflow.Ellipsis)
                            }
                            if (expanded) Text(content.documentExcerpt(), fontSize = 14.sp, color = palette.inkSecondary)
                        }
                        Text(
                            text = if (document) content.documentQuestion() else content,
                            fontSize = 15.sp,
                            lineHeight = 22.sp,
                            color = palette.inkPrimary
                        )
                    }
                }
            }

            if (showsTryAgain) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    // At very large text sizes the sentence wraps, so the button keeps its words on one line.
                    Text(
                        "No reply was saved.",
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        color = palette.inkMuted,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    Text(
                        "Try again",
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        fontWeight = FontWeight.Medium,
                        color = palette.inkPrimary,
                        modifier = Modifier.clickable(role = Role.Button, onClick = onRegenerate)
                    )
                }
            }
        }
    } else {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
            if (message.reasoning.isNotBlank()) {
                Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = palette.surface,
                    border = BorderStroke(1.dp, palette.hairline),
                    modifier = Modifier.fillMaxWidth().clickable { showThinking = !showThinking }
                ) {
                    Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            val sec = (message.thinkingSeconds ?: 1.0).roundToInt().coerceAtLeast(1)
                            Text(
                                if (isStreaming && message.content.isEmpty()) "Thinking…" else "Thought for ${sec}s",
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                color = palette.inkSecondary
                            )
                            Icon(
                                if (showThinking) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                                contentDescription = null,
                                tint = palette.inkMuted,
                                modifier = Modifier.size(16.dp)
                            )
                        }
                        if (showThinking) {
                            Spacer(Modifier.height(6.dp))
                            Text(message.reasoning, fontSize = 12.sp, lineHeight = 18.sp, color = palette.inkSecondary)
                        }
                    }
                }
            }

            if (picture != null) {
                PictureCard(picture, contentDescription = message.content)
            }

            if (message.content.isEmpty() && isStreaming && pictureWork != null) {
                PictureProgress(pictureWork)
            } else if (message.content.isEmpty() && isStreaming) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    CircularProgressIndicator(strokeWidth = 2.dp, color = palette.accent, modifier = Modifier.size(14.dp))
                    Text(
                        if (isSearching) "Searching the web for “${message.webQuery.orEmpty()}”…" else "Generating locally…",
                        fontSize = 13.sp,
                        color = palette.inkSecondary
                    )
                }
            } else {
                val segments = remember(message.content, isStreaming) {
                    CloudlessChartParser.splitSegments(message.content, isStreaming)
                }
                segments.forEach { seg ->
                    when (seg) {
                        is MessageSegment.Markdown -> {
                            Text(seg.text, fontSize = 15.sp, lineHeight = 23.sp, color = palette.inkPrimary)
                        }
                        is MessageSegment.Chart -> {
                            CloudlessChartCard(seg.spec)
                        }
                        MessageSegment.ChartBuilding -> {
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = palette.surface,
                                border = BorderStroke(1.dp, palette.hairline),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    modifier = Modifier.padding(12.dp)
                                ) {
                                    CircularProgressIndicator(strokeWidth = 2.dp, color = palette.accent, modifier = Modifier.size(14.dp))
                                    Text("Building chart…", fontSize = 12.sp, color = palette.inkSecondary)
                                }
                            }
                        }
                    }
                }
            }

            if (!isStreaming && message.content.isNotEmpty() && !message.sources.isNullOrEmpty()) {
                WebSourcesCard(message.sources)
            }

            val actions = replyActions(message.content, isLastAssistant, isStreaming)
            if (actions.any) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    if (actions.copy) {
                        val reading = readingId == message.id
                        IconButton(onClick = { onRead(message) }) {
                            Icon(if (reading) Icons.Outlined.Stop else Icons.Outlined.VolumeUp,
                                if (reading) "Stop reading" else "Read aloud", tint = palette.inkMuted)
                        }
                        Icon(
                            Icons.Outlined.ContentCopy,
                            contentDescription = "Copy reply",
                            tint = palette.inkMuted,
                            modifier = Modifier.size(16.dp).clickable { clipboard.setText(AnnotatedString(message.content)) }
                        )
                    }
                    if (picture != null && !isStreaming) {
                        Icon(
                            Icons.Outlined.Download,
                            contentDescription = "Save picture to Photos",
                            tint = palette.inkMuted,
                            modifier = Modifier.size(16.dp).clickable {
                                scope.launch {
                                    saveNote = if (onSavePicture(message)) "Saved to Pictures/Cloudless" else "Couldn't save the picture"
                                }
                            }
                        )
                    }
                    if (actions.regenerate) {
                        Icon(
                            Icons.Outlined.Refresh,
                            contentDescription = "Regenerate reply",
                            tint = palette.inkMuted,
                            modifier = Modifier.size(16.dp).clickable(onClick = onRegenerate)
                        )
                    }
                    if (!message.modelLabel.isNullOrBlank()) {
                        Text(message.modelLabel, fontSize = 11.sp, color = palette.inkMuted)
                    }
                    message.tokensPerSecond?.let { tps ->
                        if (tps > 0) Text("${tps.roundToInt()} tok/s", fontSize = 11.sp, color = palette.inkMuted)
                    }
                }
            }
            saveNote?.let { Text(it, fontSize = 11.sp, color = palette.inkMuted) }
        }
    }
}

/** A picture made on the phone, shown at its own shape and at most the width of the reply. */
@Composable
private fun PictureCard(file: File, contentDescription: String) {
    val palette = LocalCloudlessPalette.current
    val bitmap by produceState<ImageBitmap?>(null, file.path, file.lastModified()) {
        value = withContext(Dispatchers.IO) { BitmapFactory.decodeFile(file.path)?.asImageBitmap() }
    }
    val image = bitmap
    if (image == null) {
        Box(
            Modifier.fillMaxWidth().aspectRatio(1f).clip(RoundedCornerShape(14.dp)).background(palette.surface)
        )
    } else {
        Image(
            bitmap = image,
            contentDescription = contentDescription,
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .fillMaxWidth()
                .aspectRatio(image.width.toFloat() / image.height.coerceAtLeast(1))
                .clip(RoundedCornerShape(14.dp))
        )
    }
}

/** What the picture engine is doing, with a bar while the picture model downloads. */
@Composable
private fun PictureProgress(work: PictureWork) {
    val palette = LocalCloudlessPalette.current
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.hairline),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.padding(14.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CircularProgressIndicator(strokeWidth = 2.dp, color = palette.accent, modifier = Modifier.size(14.dp))
                Text(work.status, fontSize = 13.sp, lineHeight = 18.sp, color = palette.inkSecondary)
            }
            work.fraction?.let { f ->
                LinearProgressIndicator(
                    progress = { f.coerceIn(0f, 1f) },
                    color = palette.accent,
                    trackColor = palette.hairline,
                    modifier = Modifier.fillMaxWidth()
                )
            }
        }
    }
}

internal data class ReplyActions(val copy: Boolean, val regenerate: Boolean) {
    val any: Boolean get() = copy || regenerate
}

/**
 * The actions under a reply once it has stopped. A reply with no answer text, such as one stopped
 * while the model was still thinking, has nothing to copy but can still be tried again.
 */
internal fun replyActions(content: String, isLastAssistant: Boolean, isStreaming: Boolean): ReplyActions =
    ReplyActions(copy = !isStreaming && content.isNotBlank(), regenerate = !isStreaming && isLastAssistant)

/**
 * A chat that ends with the person's question has no reply under it, as when the app was closed
 * before the first word arrived. Offer to ask it again, unless a reply is on its way.
 */
internal fun offersTryAgain(messages: List<ChatMessage>, isGenerating: Boolean): Boolean =
    !isGenerating && messages.lastOrNull()?.role == MessageRole.USER

@Composable
private fun ComposerBar(state: CloudlessUiState, vm: CloudlessViewModel) {
    var searchOnceShown by remember(state.activeConversationId) { mutableStateOf(false) }
    var oneTimeQuery by remember { mutableStateOf("") }
    if (searchOnceShown) {
        val length = remember(oneTimeQuery) { WebSearchIntent.queryLength(oneTimeQuery) }
        val limit = WebSearchIntent.maxQueryLength
        val tooLong = length > limit
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { searchOnceShown = false },
            title = { Text("Search DuckDuckGo once?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("DuckDuckGo receives this query. Cloudless may open result pages and uses them in this reply.")
                    OutlinedTextField(value = oneTimeQuery, onValueChange = { oneTimeQuery = it },
                        label = { Text("Search query") }, maxLines = 4, isError = tooLong,
                        supportingText = {
                            Text(if (tooLong) "Shorten the query to $limit characters. Currently $length." else "$length of $limit characters")
                        })
                }
            },
            confirmButton = {
                TextButton(enabled = length > 0 && !tooLong && !state.isGenerating, onClick = {
                    val query = oneTimeQuery.trim()
                    searchOnceShown = false
                    vm.sendPrompt(if (state.composerText.isBlank()) query else null, searchOnce = query)
                }) { Text("Search once") }
            },
            dismissButton = { TextButton(onClick = { searchOnceShown = false }) { Text("Cancel") } }
        )
    }
    val palette = LocalCloudlessPalette.current
    var menuExpanded by remember { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(18.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.hairline),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp, vertical = 10.dp)
    ) {
        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            state.document?.let { doc ->
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(doc.label, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis,
                        color = palette.inkSecondary, fontSize = 13.sp)
                    TextButton(onClick = { vm.attach(null) }) { Text("Remove") }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                AttachButton(state, vm)
                Box(modifier = Modifier.weight(1f)) {
                    if (state.composerText.isEmpty()) {
                        Text(if (state.document == null) "Ask anything" else "Summarize this excerpt",
                            fontSize = 15.sp, color = palette.inkMuted)
                    }
                    BasicTextField(
                        value = state.composerText,
                        onValueChange = { vm.setComposerText(it) },
                        textStyle = TextStyle(fontSize = 15.sp, color = palette.inkPrimary),
                        cursorBrush = SolidColor(palette.accent),
                        maxLines = 5,
                        modifier = Modifier.fillMaxWidth()
                    )
                }
                SpeechButton(state, vm)
            }

            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
                modifier = Modifier.fillMaxWidth()
            ) {
                Box(modifier = Modifier.weight(1f)) {
                    val selectedRole = when (val sel = state.modelSelection) {
                        ModelSelection.Auto -> null
                        is ModelSelection.Specific -> MobileCatalog.model(sel.modelId)?.role
                    }
                    Surface(
                        shape = RoundedCornerShape(999.dp),
                        color = palette.canvas,
                        border = BorderStroke(1.dp, palette.hairline),
                        modifier = Modifier.clickable(role = Role.Button, onClickLabel = "Choose model") { menuExpanded = true }
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                        ) {
                            RoleGlyph(role = selectedRole, size = 13.dp)
                            Text(state.modelSelection.displayName(), maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false), fontSize = 12.sp, fontWeight = FontWeight.Medium, color = palette.inkPrimary)
                            Icon(Icons.Outlined.KeyboardArrowDown, contentDescription = null, tint = palette.inkMuted, modifier = Modifier.size(14.dp))
                        }
                    }

                    DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
                        DropdownMenuItem(
                            text = { Text("Auto (picks best local model)") },
                            onClick = {
                                vm.setModelSelection(ModelSelection.Auto)
                                menuExpanded = false
                            }
                        )
                        MobileCatalog.all.filter { state.installedModelIds.contains(it.id) }.forEach { model ->
                            DropdownMenuItem(
                                text = { Text("${model.displayName} (${model.role.label})") },
                                onClick = {
                                    vm.setModelSelection(ModelSelection.Specific(model.id))
                                    menuExpanded = false
                                }
                            )
                        }
                        HorizontalDivider(color = palette.hairline)
                        DropdownMenuItem(
                            text = { Text("Manage models & storage…") },
                            onClick = {
                                menuExpanded = false
                                vm.setShowSettings(true)
                            }
                        )
                    }
                }

                if (state.localDocumentChat) {
                    Text("Local only", color = palette.inkSecondary, fontSize = 13.sp, modifier = Modifier.padding(10.dp))
                } else TextButton(modifier = Modifier.semantics {
                    contentDescription = if (state.settings.webSearchEnabled) "Automatic web search on. Edit a one-time search"
                        else "Local only. Edit a one-time web search"
                }, enabled = !state.isGenerating, onClick = {
                    oneTimeQuery = state.composerText.trim()
                    searchOnceShown = true
                }) { Text(if (state.settings.webSearchEnabled) "Auto web" else "Local only") }

                if (state.isGenerating) {
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(32.dp)
                            .clip(CircleShape)
                            .background(palette.inkPrimary)
                            .clickable { vm.stopGeneration() }
                    ) {
                        Icon(Icons.Outlined.Stop, contentDescription = "Stop generating", tint = palette.canvas, modifier = Modifier.size(16.dp))
                    }
                } else {
                    val canSend = !state.listening && (state.composerText.isNotBlank() || state.document != null)
                    Box(
                        contentAlignment = Alignment.Center,
                        modifier = Modifier
                            .size(32.dp)
                            .clip(CircleShape)
                            .background(if (canSend) palette.inkPrimary else palette.surfaceElevated)
                            .clickable(enabled = canSend) { vm.sendPrompt() }
                    ) {
                        Icon(
                            Icons.Outlined.ArrowUpward,
                            contentDescription = "Send message",
                            tint = if (canSend) palette.canvas else palette.inkMuted,
                            modifier = Modifier.size(17.dp)
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun HistoryDrawer(
    state: CloudlessUiState,
    vm: CloudlessViewModel,
    onClose: () -> Unit
) {
    val palette = LocalCloudlessPalette.current
    ModalDrawerSheet(drawerContainerColor = palette.surface) {
        Column(modifier = Modifier.fillMaxSize().padding(16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    BrandMark(size = 20.dp)
                    Text("Cloudless", fontSize = 17.sp, fontWeight = FontWeight.SemiBold, color = palette.inkPrimary)
                }
                IconButton(onClick = {
                    vm.newChat()
                    onClose()
                }) {
                    Icon(Icons.Outlined.EditNote, contentDescription = "New chat", tint = palette.inkPrimary)
                }
            }

            OutlinedTextField(
                value = state.searchQuery,
                onValueChange = { vm.setSearchQuery(it) },
                placeholder = { Text("Search local history", fontSize = 13.sp) },
                singleLine = true,
                modifier = Modifier.fillMaxWidth()
            )

            val filtered = state.filteredConversations
            if (filtered.isEmpty()) {
                Text(
                    if (state.searchQuery.isBlank()) "No conversations yet. Everything stays on this device." else "No matching chats.",
                    fontSize = 13.sp,
                    color = palette.inkMuted,
                    modifier = Modifier.padding(vertical = 12.dp)
                )
            } else {
                val chatListState = rememberLazyListState()
                // A new chat goes in above the first row. The list holds its place on the old first row,
                // which leaves the new chat just out of view. Bring a list that was at the top back to the top.
                LaunchedEffect(filtered.first().id) {
                    if (chatListState.firstVisibleItemIndex <= 1) chatListState.scrollToItem(0)
                }
                LazyColumn(state = chatListState, verticalArrangement = Arrangement.spacedBy(4.dp), modifier = Modifier.weight(1f)) {
                    items(filtered, key = { it.id }) { conv ->
                        val active = conv.id == state.activeConversationId
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(if (active) palette.surfaceElevated else androidx.compose.ui.graphics.Color.Transparent)
                                .clickable {
                                    vm.selectConversation(conv.id)
                                    onClose()
                                }
                                .padding(horizontal = 10.dp, vertical = 9.dp)
                        ) {
                            Text(
                                conv.title,
                                fontSize = 14.sp,
                                fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                                color = palette.inkPrimary,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            IconButton(onClick = { vm.deleteConversation(conv.id) }, modifier = Modifier.size(28.dp)) {
                                Icon(Icons.Outlined.DeleteOutline, contentDescription = "Delete chat", tint = palette.inkMuted, modifier = Modifier.size(16.dp))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun WebSourcesCard(sources: List<WebSource>) {
    val palette = LocalCloudlessPalette.current
    val uriHandler = LocalUriHandler.current
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.hairline),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Text("Sources from the web", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = palette.inkSecondary)
            sources.forEachIndexed { index, source ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .clickable(role = Role.Button) { uriHandler.openUri(source.url) }
                        .padding(vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp)
                ) {
                    Text("${index + 1}. ${source.title}", fontSize = 13.sp, color = palette.accent)
                    Text(source.domain, fontSize = 11.sp, color = palette.inkMuted)
                }
            }
        }
    }
}

@Composable
private fun SpeechButton(state: CloudlessUiState, vm: CloudlessViewModel) {
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { allowed ->
        if (allowed) vm.dictate() else vm.reportError("Allow microphone access in Settings to dictate.")
    }
    when {
        state.listening -> TextButton(onClick = vm::stopSpeech) { Text("Cancel mic") }
        state.readingId != null -> IconButton(onClick = vm::stopSpeech) { Icon(Icons.Outlined.Stop, "Stop reading") }
        else -> IconButton(onClick = {
            if (android.os.Build.VERSION.SDK_INT >= 31) permission.launch(android.Manifest.permission.RECORD_AUDIO)
            else vm.reportError("Offline dictation requires Android 12 or later.")
        }) { Icon(Icons.Outlined.Mic, "Dictate on device") }
    }
}

@Composable
private fun AttachButton(state: CloudlessUiState, vm: CloudlessViewModel) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var preview by remember(state.activeConversationId) { mutableStateOf<LocalDocument?>(null) }
    var reading by remember { mutableStateOf(false) }
    val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) scope.launch {
            reading = true
            try {
                preview = withContext(Dispatchers.IO) { readDocument(context, uri, state.deviceRamGB) }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: IllegalArgumentException) {
                vm.reportError(e.message ?: "Choose a readable PDF or UTF-8 text file.")
            } catch (_: Exception) {
                vm.reportError("Cannot read that document. Choose unlocked PDF or UTF-8 text.")
            } finally {
                reading = false
            }
        }
    }
    IconButton(enabled = !reading && !state.listening, onClick = {
        val types = if (android.os.Build.VERSION.SDK_INT >= 35) arrayOf("text/*", "application/pdf") else arrayOf("text/*")
        picker.launch(types)
    }) {
        if (reading) CircularProgressIndicator(modifier = Modifier.size(18.dp))
        else Icon(Icons.Outlined.AttachFile, "Attach a local document")
    }
    preview?.let { doc ->
        androidx.compose.material3.AlertDialog(
            onDismissRequest = { preview = null },
            title = { Text(doc.label, maxLines = 2, overflow = TextOverflow.Ellipsis) },
            text = {
                Column {
                    Text("Only the selected text is saved in chat. Web search stays off for this chat.")
                    if (doc.parts.size > 1) Row {
                        TextButton(enabled = doc.index > 0, onClick = { preview = doc.copy(index = doc.index - 1) }) { Text("Previous") }
                        TextButton(enabled = doc.index < doc.parts.lastIndex, onClick = { preview = doc.copy(index = doc.index + 1) }) { Text("Next") }
                    }
                    androidx.compose.runtime.key(doc.index) {
                        Text(doc.parts[doc.index], modifier = Modifier.heightIn(max = 240.dp).verticalScroll(rememberScrollState()))
                    }
                }
            },
            confirmButton = { TextButton(onClick = { vm.attach(doc); preview = null }) { Text("Attach") } },
            dismissButton = { TextButton(onClick = { preview = null }) { Text("Cancel") } }
        )
    }
}
