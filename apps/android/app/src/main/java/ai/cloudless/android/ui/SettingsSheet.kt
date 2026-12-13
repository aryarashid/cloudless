package ai.cloudless.android.ui

import ai.cloudless.android.models.PictureSupport
import ai.cloudless.android.models.PictureCatalog
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import ai.cloudless.android.CloudlessUiState
import ai.cloudless.android.CloudlessViewModel
import ai.cloudless.android.engine.DownloadPhase
import ai.cloudless.android.models.AppearancePreference
import ai.cloudless.android.models.MobileCatalog
import ai.cloudless.android.models.MobileModelDefinition
import ai.cloudless.android.models.formatBytes

@Composable
private fun ChatArchiveSection(state: CloudlessUiState, vm: CloudlessViewModel) {
    var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
    var notice by rememberSaveable { mutableStateOf<String?>(null) }
    val create = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/json")) { uri ->
        if (uri != null) vm.exportArchive(uri, selectedId) { notice = it }
    }
    val open = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) vm.restoreArchive(uri) { notice = it }
    }
    SectionBlock("Chat archives") {
        Text("Save your messages and pictures to a file you choose, or restore missing chats from a Cloudless archive.")
        TextButton(enabled = state.activeConversationId != null, onClick = {
            selectedId = state.activeConversationId
            create.launch("Cloudless chat.json")
        }) { Text("Export this chat") }
        TextButton(enabled = state.conversations.isNotEmpty(), onClick = {
            selectedId = null
            create.launch("Cloudless chats.json")
        }) { Text("Export all chats") }
        TextButton(enabled = !state.isGenerating, onClick = { open.launch(arrayOf("application/json", "application/octet-stream")) }) {
            Text("Restore chats from file")
        }
        notice?.let { Text(it) }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SettingsSheet(
    state: CloudlessUiState,
    vm: CloudlessViewModel,
    onDismiss: () -> Unit
) {
    val palette = LocalCloudlessPalette.current
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = palette.canvas,
        dragHandle = null
    ) {
        // The sheet is its own window and picks the colour of its status bar icons when it opens.
        // Switching appearance in here would leave white icons on Daylight until it is reopened.
        val sheetWindow = (LocalView.current.parent as? DialogWindowProvider)?.window
        val dark = usesDarkAppearance(state.settings.appearance, isSystemInDarkTheme())
        DisposableEffect(sheetWindow, dark) {
            if (sheetWindow != null) {
                WindowCompat.getInsetsController(sheetWindow, sheetWindow.decorView).apply {
                    isAppearanceLightStatusBars = !dark
                    isAppearanceLightNavigationBars = !dark
                }
            }
            onDispose {}
        }
        if (state.settingsSaveFailed) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 20.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text("Settings apply for this session only. Free up space and retry.",
                    modifier = Modifier.weight(1f), fontSize = 13.sp, color = palette.inkPrimary)
                TextButton(onClick = vm::retrySettingsSave) { Text("Retry") }
            }
        }
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 18.dp),
            verticalArrangement = Arrangement.spacedBy(20.dp)
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
                modifier = Modifier.fillMaxWidth()
            ) {
                Text("Settings", fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = palette.inkPrimary)
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Outlined.Close, contentDescription = "Close settings", tint = palette.inkPrimary)
                }
            }

            // Local Models
            SectionBlock("Local models") {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = palette.surface,
                    border = BorderStroke(1.dp, palette.hairline)
                ) {
                    Column {
                        MobileCatalog.all.forEachIndexed { idx, model ->
                            ModelRow(model, state, vm)
                            if (idx < MobileCatalog.all.lastIndex) {
                                HorizontalDivider(color = palette.hairline, modifier = Modifier.padding(start = 42.dp))
                            }
                        }
                    }
                }
                Text(
                    "Every weight downloads from a pinned 40-character Hugging Face commit and is verified against its SHA-256 digest before loading.",
                    fontSize = 12.sp,
                    color = palette.inkMuted
                )
            }

            SectionBlock("Pictures") {
                PicturesBlock(state, vm)
            }

            ChatArchiveSection(state, vm)

            // Storage
            SectionBlock("Storage") {
                val usage = state.storageUsage
                val ratio = usage.limitBytes?.let { lim ->
                    if (lim > 0) (usage.modelStorageBytes.toFloat() / lim.toFloat()).coerceIn(0f, 1f) else 0f
                } ?: 0f

                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = palette.surface,
                    border = BorderStroke(1.dp, palette.hairline)
                ) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Row(
                            verticalAlignment = Alignment.Bottom,
                            horizontalArrangement = Arrangement.SpaceBetween,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(modifier = Modifier.weight(1f), verticalAlignment = Alignment.Bottom,
                                horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(formatBytes(if (usage.limitBytes == null) usage.totalBytes else usage.modelStorageBytes), fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = palette.inkPrimary)
                                state.settings.storageLimitGB?.let { gb ->
                                    Text("of $gb GB model limit", fontSize = 12.sp, color = palette.inkSecondary)
                                }
                            }
                            Text("${formatBytes(usage.freeDiskBytes)} free", fontSize = 12.sp, color = palette.inkMuted)
                        }

                        if (usage.limitBytes != null) {
                            LinearProgressIndicator(
                                progress = { ratio },
                                color = if (ratio > 0.85f) palette.sunGold else palette.accent,
                                trackColor = palette.surfaceElevated,
                                modifier = Modifier.fillMaxWidth().height(6.dp).clip(RoundedCornerShape(3.dp))
                            )
                        }

                        StorageLine("Models", formatBytes(usage.modelsBytes))
                        if (usage.downloadBytes > 0) StorageLine("Saved downloads", formatBytes(usage.downloadBytes))
                        StorageLine("Chat history", formatBytes(usage.historyBytes))
                        StorageLine("Temporary cache", formatBytes(usage.cacheBytes))

                        HorizontalDivider(color = palette.hairline)

                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.fillMaxWidth()) {
                            val options: List<Pair<String, Int?>> = listOf("4 GB" to 4, "8 GB" to 8, "16 GB" to 16, "Unlimited" to null)
                            options.forEach { (label, gb) ->
                                val selected = state.settings.storageLimitGB == gb
                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier
                                        .weight(1f)
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(if (selected) palette.inkPrimary else palette.canvas)
                                        .clickable { vm.setStorageLimit(gb) }
                                        .padding(vertical = 7.dp)
                                ) {
                                    Text(
                                        label,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium,
                                        color = if (selected) palette.canvas else palette.inkPrimary
                                    )
                                }
                            }
                        }

                        OutlinedButton(
                            onClick = { vm.clearCache() },
                            enabled = usage.cacheBytes > 0,
                            border = BorderStroke(1.dp, palette.hairline),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text("Clean up temporary cache", fontSize = 13.sp)
                        }
                    }
                }
            }

            SectionBlock("Web") {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = palette.surface,
                    border = BorderStroke(1.dp, palette.hairline)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text("Automatic web search", fontSize = 15.sp, color = palette.inkPrimary)
                        Switch(checked = state.settings.webSearchEnabled, onCheckedChange = vm::setWebSearchEnabled)
                    }
                }
                Text(
                    "When a question needs current facts, such as news, weather or events, Cloudless sends a short search query to DuckDuckGo and gives the results to the local model. Leave automatic search off to keep regular messages local. You can send an edited query once from the composer.",
                    fontSize = 12.sp,
                    color = palette.inkMuted
                )
            }

            // Appearance
            SectionBlock("Appearance") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(palette.surface)
                        .padding(4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    AppearancePreference.entries.forEach { pref ->
                        val selected = state.settings.appearance == pref
                        Box(
                            contentAlignment = Alignment.Center,
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(9.dp))
                                .background(if (selected) palette.canvas else Color.Transparent)
                                .clickable { vm.setAppearance(pref) }
                                .padding(vertical = 9.dp)
                        ) {
                            Text(
                                pref.label,
                                fontSize = 13.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                color = if (selected) palette.inkPrimary else palette.inkSecondary
                            )
                        }
                    }
                }
            }

            // Device info
            SectionBlock("This device") {
                Surface(
                    shape = RoundedCornerShape(14.dp),
                    color = palette.surface,
                    border = BorderStroke(1.dp, palette.hairline)
                ) {
                    Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        StorageLine("Engine", if (state.localBinaryReady) "llama.cpp b12973 (arm64)" else "Bundled runtime unavailable")
                        StorageLine("Memory", "${state.deviceRamGB} GB")
                        StorageLine("Privacy", if (state.settings.webSearchEnabled) "Chats on device, no telemetry" else "Local only, no telemetry")
                    }
                }
            }

            Spacer(Modifier.height(16.dp))
        }
    }
}

/** Which picture model this phone uses, or why it can't make pictures. */
@Composable
private fun PicturesBlock(state: CloudlessUiState, vm: CloudlessViewModel) {
    val palette = LocalCloudlessPalette.current
    val uriHandler = LocalUriHandler.current
    val model = PictureCatalog.pocketStudio
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.hairline)
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            when (val support = state.pictureSupport) {
                is PictureSupport.Available -> {
                    StorageLine("Picture model", model.displayName)
                    val progress = state.activeDownloads[model.id]
                    val saved = state.pausedDownloads[model.id]
                    StorageLine("Status", when {
                        state.pictureModelInstalled -> "Downloaded, ${model.formattedSize}"
                        state.pictureWork != null -> state.pictureWork.status
                        progress?.phase == DownloadPhase.VERIFYING -> "Verifying download..."
                        progress != null -> "${formatBytes(progress.receivedBytes)} of ${formatBytes(progress.totalBytes)}"
                        saved != null -> "Paused, ${formatBytes(saved)} saved"
                        else -> "Downloads on your first picture (${model.formattedSize})"
                    })
                    if (state.pictureWork == null && !state.pictureModelInstalled) {
                        state.downloadErrors[model.id]?.let { Text(it, fontSize = 12.sp, color = palette.inkPrimary) }
                    }
                    if (state.pictureWork == null && !state.pictureModelInstalled && (progress != null || saved != null)) {
                        Row {
                            if (state.activeDownloads.containsKey(model.id)) {
                                TextButton(onClick = { vm.cancelDownload(model) }) { Text("Pause") }
                            } else {
                                TextButton(onClick = { vm.startDownload(model) }) { Text("Resume") }
                                TextButton(onClick = { vm.discardDownload(model) }) { Text("Delete partial") }
                            }
                        }
                    }
                    if (state.pictureModelInstalled) {
                        OutlinedButton(
                            onClick = { vm.deletePictureModel() },
                            enabled = state.pictureWork == null,
                            border = BorderStroke(1.dp, palette.hairline),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text("Remove picture model", color = palette.inkPrimary, fontSize = 13.sp)
                        }
                    }
                }
                is PictureSupport.Unavailable -> {
                    Text(support.reason, fontSize = 13.sp, lineHeight = 19.sp, color = palette.inkSecondary)
                }
            }
        }
    }
    Text(
        "Ask in plain words, such as \"draw a lighthouse at dusk\". Pictures are made on this phone at 512 by 512 and never leave it unless you save or share them. ${model.displayName} is SDXS-512 DreamShaper under the ${PictureCatalog.LICENSE_NAME} licence.",
        fontSize = 12.sp,
        color = palette.inkMuted
    )
    Text(
        "Read the licence",
        fontSize = 12.sp,
        fontWeight = FontWeight.Medium,
        color = palette.inkPrimary,
        modifier = Modifier.clickable(role = Role.Button) { uriHandler.openUri(PictureCatalog.LICENSE_URL) }
    )
}

@Composable
private fun SectionBlock(title: String, content: @Composable () -> Unit) {
    val palette = LocalCloudlessPalette.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
            title,
            fontSize = 11.sp,
            fontWeight = FontWeight.SemiBold,
            color = palette.inkMuted,
            modifier = Modifier.semantics { heading() }
        )
        content()
    }
}

@Composable
private fun StorageLine(label: String, value: String) {
    val palette = LocalCloudlessPalette.current
    Row(horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
        Text(label, fontSize = 13.sp, color = palette.inkSecondary)
        Text(value, fontSize = 13.sp, color = palette.inkPrimary)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ModelRow(model: MobileModelDefinition, state: CloudlessUiState, vm: CloudlessViewModel) {
    val palette = LocalCloudlessPalette.current
    val installed = state.installedModelIds.contains(model.id)
    val badge = MobileCatalog.recommendationLabel(model.id, state.deviceRamGB)
    val progress = state.activeDownloads[model.id]
    val error = state.downloadErrors[model.id]

    Column(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Box(modifier = Modifier.padding(top = 3.dp)) {
                RoleGlyph(role = model.role, size = 15.dp)
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                    itemVerticalAlignment = Alignment.CenterVertically
                ) {
                    Text(model.displayName, fontSize = 15.sp, fontWeight = FontWeight.SemiBold, color = palette.inkPrimary)
                    if (badge != null) {
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(palette.accent.copy(alpha = 0.14f))
                                .padding(horizontal = 7.dp, vertical = 2.dp)
                        ) {
                            Text(badge, fontSize = 10.sp, fontWeight = FontWeight.SemiBold, color = palette.accent)
                        }
                    }
                }
                Text(model.tagline, fontSize = 13.sp, color = palette.inkSecondary)
                Text(
                    "${model.parameterLabel} / ${model.quantization} / ${model.formattedSize}",
                    fontSize = 11.sp,
                    color = palette.inkMuted
                )
            }

            when {
                installed -> {
                    IconButton(onClick = { vm.deleteModel(model) }) {
                        Icon(Icons.Outlined.DeleteOutline, contentDescription = "Delete ${model.displayName}", tint = palette.inkSecondary)
                    }
                }
                progress != null -> {
                    TextButton(
                        onClick = { vm.cancelDownload(model) },
                        modifier = Modifier.semantics { contentDescription = "Pause ${model.displayName}" }
                    ) {
                        Text("Pause", fontSize = 12.sp, color = palette.inkSecondary)
                    }
                }
                state.pausedDownloads.containsKey(model.id) -> TextButton(
                    onClick = { vm.startDownload(model) },
                    modifier = Modifier.semantics { contentDescription = "Resume ${model.displayName}" }
                ) {
                    Text("Resume")
                }
                else -> {
                    IconButton(onClick = { vm.startDownload(model) }) {
                        Icon(Icons.Outlined.Download, contentDescription = "Download ${model.displayName}", tint = palette.accent)
                    }
                }
            }
        }

        if (progress == null) {
            state.pausedDownloads[model.id]?.let { bytes ->
                TextButton(
                    onClick = { vm.discardDownload(model) },
                    modifier = Modifier.semantics { contentDescription = "Delete partial download for ${model.displayName}" }
                ) { Text("Delete partial (${formatBytes(bytes)})") }
            }
        }
        if (progress != null) {
            LinearProgressIndicator(
                progress = { progress.fraction },
                color = palette.accent,
                trackColor = palette.surfaceElevated,
                modifier = Modifier.fillMaxWidth().height(5.dp).clip(RoundedCornerShape(3.dp))
            )
            Row(horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
                val status = if (progress.phase == DownloadPhase.VERIFYING) "Verifying SHA-256…" else "${(progress.fraction * 100).toInt()}%"
                Text(status, fontSize = 11.sp, color = palette.inkSecondary)
                if (progress.phase == DownloadPhase.DOWNLOADING) {
                    Text("${formatBytes(progress.receivedBytes)} of ${formatBytes(progress.totalBytes)}", fontSize = 11.sp, color = palette.inkMuted)
                }
            }
        }

        if (!error.isNullOrBlank()) {
            Text(error, fontSize = 12.sp, color = Color(0xFFDC2626))
        }
    }
}
