package ai.cloudless.android.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LocalTextStyle
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.cloudless.android.models.CloudlessChartSpec
import kotlin.math.max
import kotlin.math.roundToInt

@Composable
fun CloudlessChartCard(spec: CloudlessChartSpec) {
    val palette = LocalCloudlessPalette.current
    val colors = listOf(palette.chartCobalt, palette.chartAmber, palette.chartTeal, palette.chartSlate)
    var showTable by remember { mutableStateOf(false) }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = palette.surface,
        border = BorderStroke(1.dp, palette.hairline),
        modifier = Modifier.fillMaxWidth()
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
                modifier = Modifier.fillMaxWidth()
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = spec.title,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.inkPrimary,
                        modifier = Modifier.semantics { heading() }
                    )
                    if (!spec.subtitle.isNullOrBlank()) {
                        Text(
                            text = spec.subtitle,
                            fontSize = 12.sp,
                            color = palette.inkSecondary
                        )
                    }
                }
                if (!spec.type.equals("kpi", ignoreCase = true)) {
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .background(palette.surfaceElevated)
                            .padding(2.dp)
                    ) {
                        ToggleChip("Chart", !showTable) { showTable = false }
                        ToggleChip("Table", showTable) { showTable = true }
                    }
                }
            }

            val legend = chartLegendEntries(spec)
            if (legend.isNotEmpty()) {
                // A donut can have many slices, so the legend wraps onto more lines when it runs out of room.
                FlowRow(
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    legend.forEach { entry ->
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                            val swatchColor = colors[entry.colorIndex % colors.size]
                            val shapeIdx = if (spec.type.equals("line", ignoreCase = true) || spec.type.equals("area", ignoreCase = true)) entry.colorIndex % 4 else 0
                            Canvas(modifier = Modifier.size(8.dp)) {
                                drawSeriesMarker(swatchColor, Offset(size.width / 2f, size.height / 2f), size.minDimension / 2f, shapeIdx)
                            }
                            Text(entry.label, fontSize = 12.sp, color = palette.inkSecondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }

            when {
                spec.type.equals("kpi", ignoreCase = true) && spec.metrics.isNotEmpty() -> {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        spec.metrics.take(3).forEach { metric ->
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = palette.canvas,
                                border = BorderStroke(1.dp, palette.hairline),
                                modifier = Modifier.weight(1f)
                            ) {
                                Column(modifier = Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                    Text(metric.label, fontSize = 11.sp, color = palette.inkSecondary)
                                    Text(metric.value, fontSize = 18.sp, fontWeight = FontWeight.SemiBold, color = palette.inkPrimary)
                                    if (!metric.delta.isNullOrBlank()) {
                                        Text(metric.delta, fontSize = 11.sp, fontWeight = FontWeight.Medium, color = palette.accent)
                                    }
                                }
                            }
                        }
                    }
                }
                showTable -> ChartTable(spec)
                spec.type.equals("donut", ignoreCase = true) || spec.type.equals("pie", ignoreCase = true) -> {
                    DonutCanvas(spec, colors)
                }
                spec.type.equals("bar", ignoreCase = true) -> {
                    BarCanvas(spec, colors)
                }
                else -> {
                    LineCanvas(spec, colors, filled = spec.type.equals("area", ignoreCase = true))
                }
            }

            if (!spec.takeaway.isNullOrBlank()) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Box(
                        modifier = Modifier
                            .width(3.dp)
                            .height(16.dp)
                            .clip(RoundedCornerShape(2.dp))
                            .background(palette.sunGold)
                    )
                    Text(spec.takeaway, fontSize = 12.sp, color = palette.inkSecondary)
                }
            }
        }
    }
}

@Composable
private fun ToggleChip(label: String, selected: Boolean, onClick: () -> Unit) {
    val palette = LocalCloudlessPalette.current
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(if (selected) palette.canvas else androidx.compose.ui.graphics.Color.Transparent)
            .clickable(role = Role.Tab, onClick = onClick)
            .semantics { this.selected = selected }
            .padding(horizontal = 10.dp, vertical = 4.dp)
    ) {
        Text(
            text = label,
            fontSize = 11.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            color = if (selected) palette.inkPrimary else palette.inkSecondary
        )
    }
}

@Composable
private fun LineCanvas(spec: CloudlessChartSpec, colors: List<androidx.compose.ui.graphics.Color>, filled: Boolean) {
    val palette = LocalCloudlessPalette.current
    val finiteVals = spec.series.flatMap { it.values }.filter { it.isFinite() }
    val minVal = (finiteVals.minOrNull() ?: 0.0).coerceAtMost(0.0)
    val maxVal = (finiteVals.maxOrNull() ?: 1.0).coerceAtLeast(0.0)
    val span = (maxVal - minVal).takeIf { it > 0.0 } ?: 1.0
    val count = max(2, spec.labels.size.coerceAtLeast(spec.series.maxOfOrNull { it.values.size } ?: 2))

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(160.dp)
        ) {
            val padTop = 10f
            val padBottom = 10f
            val chartH = size.height - padTop - padBottom
            fun yFor(v: Double): Float {
                val safe = if (v.isFinite()) v else 0.0
                val norm = ((safe - minVal) / span).toFloat().coerceIn(0f, 1f)
                return padTop + chartH * (1f - norm)
            }
            val zeroY = yFor(0.0)
            for (g in 0..2) {
                val y = padTop + chartH * (g / 2f)
                drawLine(palette.hairline, Offset(0f, y), Offset(size.width, y), strokeWidth = 1.5f)
            }
            if (minVal < 0.0) {
                drawLine(palette.inkMuted.copy(alpha = 0.45f), Offset(0f, zeroY), Offset(size.width, zeroY), strokeWidth = 2f)
            }
            spec.series.forEachIndexed { sIdx, s ->
                val color = colors[sIdx % colors.size]
                val path = Path()
                val fillPath = Path()
                s.values.forEachIndexed { i, v ->
                    val x = if (count <= 1) size.width / 2f else size.width * (i.toFloat() / (count - 1).toFloat())
                    val y = yFor(v)
                    if (i == 0) {
                        path.moveTo(x, y)
                        fillPath.moveTo(x, zeroY)
                        fillPath.lineTo(x, y)
                    } else {
                        path.lineTo(x, y)
                        fillPath.lineTo(x, y)
                    }
                    drawSeriesMarker(color, Offset(x, y), 5.5f, sIdx % 4)
                }
                if (filled && s.values.isNotEmpty()) {
                    val lastX = size.width * ((s.values.size - 1).toFloat() / (count - 1).toFloat())
                    fillPath.lineTo(lastX, zeroY)
                    fillPath.close()
                    drawPath(fillPath, color.copy(alpha = 0.16f))
                }
                drawPath(path, color, style = Stroke(width = 4.5f, cap = StrokeCap.Round))
            }
        }
        if (spec.labels.isNotEmpty()) {
            AxisLabels(spec.labels) { index -> index.toFloat() / (count - 1).toFloat() }
        }
    }
}

private fun androidx.compose.ui.graphics.drawscope.DrawScope.drawSeriesMarker(
    color: androidx.compose.ui.graphics.Color,
    center: Offset,
    radius: Float,
    shape: Int
) {
    when (shape % 4) {
        1 -> {
            val side = radius * 1.75f
            drawRect(color, topLeft = Offset(center.x - side / 2f, center.y - side / 2f), size = Size(side, side))
        }
        2 -> {
            val d = radius * 1.25f
            val path = Path().apply {
                moveTo(center.x, center.y - d)
                lineTo(center.x + d, center.y)
                lineTo(center.x, center.y + d)
                lineTo(center.x - d, center.y)
                close()
            }
            drawPath(path, color)
        }
        3 -> {
            val h = radius * 1.3f
            val w = radius * 1.25f
            val path = Path().apply {
                moveTo(center.x, center.y - h)
                lineTo(center.x + w, center.y + h * 0.85f)
                lineTo(center.x - w, center.y + h * 0.85f)
                close()
            }
            drawPath(path, color)
        }
        else -> drawCircle(color, radius = radius, center = center)
    }
}

@Composable
private fun BarCanvas(spec: CloudlessChartSpec, colors: List<androidx.compose.ui.graphics.Color>) {
    val palette = LocalCloudlessPalette.current
    val finiteVals = spec.series.flatMap { it.values }.filter { it.isFinite() }
    val minVal = (finiteVals.minOrNull() ?: 0.0).coerceAtMost(0.0)
    val maxVal = (finiteVals.maxOrNull() ?: 1.0).coerceAtLeast(0.0)
    val span = (maxVal - minVal).takeIf { it > 0.0 } ?: 1.0
    val groups = max(1, spec.labels.size.coerceAtLeast(spec.series.maxOfOrNull { it.values.size } ?: 1))
    val seriesCount = max(1, spec.series.size)

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(160.dp)
        ) {
            val padTop = 8f
            val padBottom = 8f
            val chartH = size.height - padTop - padBottom
            fun yFor(v: Double): Float {
                val safe = if (v.isFinite()) v else 0.0
                val norm = ((safe - minVal) / span).toFloat().coerceIn(0f, 1f)
                return padTop + chartH * (1f - norm)
            }
            val zeroY = yFor(0.0)
            val groupW = size.width / groups
            val barW = (groupW * 0.66f) / seriesCount
            val groupPad = (groupW - barW * seriesCount) / 2f
            drawLine(palette.hairline, Offset(0f, zeroY), Offset(size.width, zeroY), strokeWidth = 1.8f)
            for (g in 0 until groups) {
                spec.series.forEachIndexed { sIdx, s ->
                    val v = s.values.getOrNull(g) ?: return@forEachIndexed
                    val valY = yFor(v)
                    val top = minOf(zeroY, valY)
                    val h = kotlin.math.abs(zeroY - valY).coerceAtLeast(2f)
                    val x = g * groupW + groupPad + sIdx * barW
                    drawRect(
                        color = colors[sIdx % colors.size],
                        topLeft = Offset(x, top),
                        size = Size((barW - 4f).coerceAtLeast(4f), h)
                    )
                }
            }
        }
        if (spec.labels.isNotEmpty()) {
            AxisLabels(spec.labels) { index -> (index + 0.5f) / groups }
        }
    }
}

/** Where each axis label starts when it is centred on its point and kept inside the row. */
internal fun axisLabelStarts(widths: List<Int>, centres: List<Float>, rowWidth: Int): List<Int> =
    widths.indices.map { index ->
        (centres[index] - widths[index] / 2f).roundToInt().coerceIn(0, (rowWidth - widths[index]).coerceAtLeast(0))
    }

/**
 * How many labels to step over so the ones shown stay [gap] apart: 1 shows every label, 2 every
 * second one. Twelve month names on a narrow phone thin out instead of running together.
 */
internal fun axisLabelStep(widths: List<Int>, starts: List<Int>, gap: Int): Int {
    for (step in 1 until widths.size) {
        val shown = widths.indices.filter { it % step == 0 }
        if (shown.zipWithNext().all { (a, b) -> starts[a] + widths[a] + gap <= starts[b] }) return step
    }
    return widths.size.coerceAtLeast(1)
}

/**
 * The labels under a line or bar chart. [centreFraction] says where along the width a label's
 * point or group of bars sits, so each label is drawn right under it.
 */
@Composable
private fun AxisLabels(labels: List<String>, centreFraction: (Int) -> Float) {
    val palette = LocalCloudlessPalette.current
    Layout(
        modifier = Modifier.fillMaxWidth(),
        content = {
            labels.forEach { label ->
                Text(label, fontSize = 11.sp, color = palette.inkMuted, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis)
            }
        }
    ) { measurables, constraints ->
        val rowWidth = constraints.maxWidth
        val placeables = measurables.map { it.measure(Constraints(maxWidth = rowWidth)) }
        val widths = placeables.map { it.width }
        val starts = axisLabelStarts(widths, widths.indices.map { rowWidth * centreFraction(it) }, rowWidth)
        val step = axisLabelStep(widths, starts, gap = 6.dp.roundToPx())
        layout(rowWidth, placeables.maxOfOrNull { it.height } ?: 0) {
            placeables.forEachIndexed { index, placeable ->
                if (index % step == 0) placeable.place(starts[index], 0)
            }
        }
    }
}

internal data class LegendEntry(val label: String, val colorIndex: Int)

/**
 * A donut is coloured by slice, so its legend names the slices, each with the colour index
 * [computeDonutSlices] draws it in. Other charts are coloured by series and name those.
 */
internal fun chartLegendEntries(spec: CloudlessChartSpec): List<LegendEntry> {
    if (spec.type.equals("kpi", ignoreCase = true)) return emptyList()
    if (spec.type.equals("donut", ignoreCase = true) || spec.type.equals("pie", ignoreCase = true)) {
        val slices = spec.labels.mapIndexed { index, label -> LegendEntry(label, index) }.filter { it.label.isNotBlank() }
        if (slices.isNotEmpty()) return slices
    }
    return spec.series.mapIndexed { index, series -> LegendEntry(series.name, index) }
}

internal data class DonutSlice(
    val colorIndex: Int,
    val startAngle: Float,
    val sweepAngle: Float
)

internal fun computeDonutSlices(values: List<Double>): List<DonutSlice> {
    val sanitized = values.map { if (it.isFinite() && it > 0.0) it else 0.0 }
    val total = sanitized.sum()
    if (total <= 0.0 || !total.isFinite()) return emptyList()
    val positiveCount = sanitized.count { it > 0.0 }
    var startAngle = -90f
    val slices = ArrayList<DonutSlice>(positiveCount)
    sanitized.forEachIndexed { index, value ->
        if (value <= 0.0) return@forEachIndexed
        val rawSweep = (value / total * 360.0).toFloat()
        val gap = if (positiveCount > 1 && rawSweep > 3f) 2f else 0f
        slices += DonutSlice(colorIndex = index, startAngle = startAngle, sweepAngle = rawSweep - gap)
        startAngle += rawSweep
    }
    return slices
}

@Composable
private fun DonutCanvas(spec: CloudlessChartSpec, colors: List<androidx.compose.ui.graphics.Color>) {
    val palette = LocalCloudlessPalette.current
    val vals = spec.series.firstOrNull()?.values ?: emptyList()
    val slices = computeDonutSlices(vals)
    Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Canvas(modifier = Modifier.size(150.dp)) {
            if (slices.isEmpty()) {
                drawArc(
                    color = palette.hairline,
                    startAngle = 0f,
                    sweepAngle = 360f,
                    useCenter = false,
                    style = Stroke(width = 34f, cap = StrokeCap.Butt)
                )
            } else {
                slices.forEach { slice ->
                    drawArc(
                        color = colors[slice.colorIndex % colors.size],
                        startAngle = slice.startAngle,
                        sweepAngle = slice.sweepAngle,
                        useCenter = false,
                        style = Stroke(width = 34f, cap = StrokeCap.Butt)
                    )
                }
            }
        }
    }
}

@Composable
private fun ChartTable(spec: CloudlessChartSpec) {
    val palette = LocalCloudlessPalette.current
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val cellStyle = LocalTextStyle.current.copy(fontSize = 12.sp)
    val headerStyle = cellStyle.copy(fontWeight = FontWeight.SemiBold)
    // Each column is as wide as its widest text, so every value sits right under its heading.
    val columnWidths = remember(spec, density, cellStyle) {
        spec.series.map { s ->
            val heading = measurer.measure(s.name, headerStyle, maxLines = 1).size.width
            val widestValue = spec.labels.indices.maxOfOrNull { measurer.measure(s.tableValue(it), cellStyle, maxLines = 1).size.width } ?: 0
            with(density) { max(heading, widestValue).toDp() + 1.dp }.coerceIn(36.dp, 132.dp)
        }
    }
    BoxWithConstraints {
        // The names keep room to be read. With many series the table scrolls sideways instead.
        val valuesWidth = columnWidths.fold(0.dp) { sum, width -> sum + width + 12.dp }
        val tableWidth = (96.dp + valuesWidth).coerceAtLeast(maxWidth)
        Column(
            modifier = Modifier.horizontalScroll(rememberScrollState()).width(tableWidth),
            verticalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Row(modifier = Modifier.fillMaxWidth()) {
                Text("Item", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = palette.inkSecondary, modifier = Modifier.weight(1f))
                spec.series.forEachIndexed { column, s ->
                    Text(
                        s.name,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        color = palette.inkSecondary,
                        textAlign = TextAlign.End,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.padding(start = 12.dp).width(columnWidths[column])
                    )
                }
            }
            HorizontalDivider(color = palette.hairline)
            spec.labels.forEachIndexed { idx, label ->
                Row(modifier = Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
                    Text(label, fontSize = 12.sp, color = palette.inkPrimary, modifier = Modifier.weight(1f))
                    spec.series.forEachIndexed { column, s ->
                        Text(
                            s.tableValue(idx),
                            fontSize = 12.sp,
                            color = palette.inkPrimary,
                            textAlign = TextAlign.End,
                            maxLines = 1,
                            modifier = Modifier.padding(start = 12.dp).width(columnWidths[column])
                        )
                    }
                }
            }
        }
    }
}
