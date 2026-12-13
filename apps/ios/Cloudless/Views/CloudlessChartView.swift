import Charts
import SwiftUI

public struct CloudlessChartView: View {
    public let spec: CloudlessChartSpec
    @State private var showTable = false
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private static let palette: [Color] = [
        CloudlessTheme.chartCobalt,
        CloudlessTheme.chartAmber,
        CloudlessTheme.chartTeal,
        CloudlessTheme.chartSlate,
    ]

    public init(spec: CloudlessChartSpec) {
        self.spec = spec
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: 10) {
                    chartHeaderText
                    if spec.type.lowercased() != "kpi" {
                        chartModePicker
                    }
                }
            } else {
                HStack(alignment: .center, spacing: 8) {
                    chartHeaderText
                    Spacer(minLength: 8)
                    if spec.type.lowercased() != "kpi" {
                        chartModePicker
                            .frame(width: 124)
                    }
                }
            }

            if spec.type.lowercased() == "kpi", let metrics = spec.metrics, !metrics.isEmpty {
                kpiGrid(metrics)
            } else if showTable {
                tableView
            } else {
                chartView
            }

            if let takeaway = spec.takeaway, !takeaway.isEmpty {
                HStack(alignment: .top, spacing: 8) {
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(CloudlessTheme.sunGold)
                        .frame(width: 3)
                    Text(takeaway)
                        .font(.caption)
                        .foregroundStyle(CloudlessTheme.inkSecondary)
                }
                .padding(.top, 2)
            }
        }
        .padding(14)
        .background(CloudlessTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(CloudlessTheme.hairline, lineWidth: 1)
        )
    }

    private var chartHeaderText: some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(spec.title)
                .font(.system(.subheadline, weight: .semibold))
                .foregroundStyle(CloudlessTheme.inkPrimary)
                .accessibilityAddTraits(.isHeader)
            if let subtitle = spec.subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(.caption)
                    .foregroundStyle(CloudlessTheme.inkSecondary)
            }
        }
    }

    private var chartModePicker: some View {
        Picker("View", selection: $showTable) {
            Text("Chart").tag(false)
            Text("Table").tag(true)
        }
        .pickerStyle(.segmented)
    }

    private struct ChartPoint: Identifiable {
        let id: String
        let label: String
        let series: String
        let value: Double
    }

    private var points: [ChartPoint] {
        let labels = spec.labels ?? []
        let allSeries = spec.series ?? []
        var out: [ChartPoint] = []
        for s in allSeries {
            for (idx, val) in s.values.enumerated() {
                let label = idx < labels.count ? labels[idx] : "#\(idx + 1)"
                out.append(ChartPoint(id: "\(s.name)-\(idx)", label: label, series: s.name, value: val))
            }
        }
        return out
    }

    @ViewBuilder
    private var chartView: some View {
        let chartType = spec.type.lowercased()
        let seriesNames = (spec.series ?? []).map(\.name)
        let colorDomain = seriesNames.isEmpty ? ["Value"] : seriesNames
        let colorRange = Array(Self.palette.prefix(max(1, colorDomain.count)))

        if chartType == "donut" || chartType == "pie" {
            Chart(points) { pt in
                SectorMark(
                    angle: .value("Value", max(0, pt.value)),
                    innerRadius: .ratio(0.56),
                    angularInset: 1.5
                )
                .foregroundStyle(by: .value("Category", pt.label))
            }
            .frame(height: 196)
        } else if chartType == "bar" {
            Chart(points) { pt in
                BarMark(
                    x: .value("Label", pt.label),
                    y: .value(spec.unit ?? "Value", pt.value)
                )
                .foregroundStyle(by: .value("Series", pt.series))
                .position(by: .value("Series", pt.series))
                .cornerRadius(4)
            }
            .chartForegroundStyleScale(domain: colorDomain, range: colorRange)
            .frame(height: 196)
        } else if chartType == "area" {
            Chart(points) { pt in
                AreaMark(
                    x: .value("Label", pt.label),
                    y: .value(spec.unit ?? "Value", pt.value)
                )
                .foregroundStyle(by: .value("Series", pt.series))
                .opacity(0.22)
                LineMark(
                    x: .value("Label", pt.label),
                    y: .value(spec.unit ?? "Value", pt.value)
                )
                .foregroundStyle(by: .value("Series", pt.series))
                .lineStyle(StrokeStyle(lineWidth: 2))
                .symbol(by: .value("Series", pt.series))
            }
            .chartForegroundStyleScale(domain: colorDomain, range: colorRange)
            .frame(height: 196)
        } else {
            Chart(points) { pt in
                LineMark(
                    x: .value("Label", pt.label),
                    y: .value(spec.unit ?? "Value", pt.value)
                )
                .foregroundStyle(by: .value("Series", pt.series))
                .lineStyle(StrokeStyle(lineWidth: 2.2))
                .symbol(by: .value("Series", pt.series))
            }
            .chartForegroundStyleScale(domain: colorDomain, range: colorRange)
            .frame(height: 196)
        }
    }

    private func kpiGrid(_ metrics: [CloudlessChartMetric]) -> some View {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 10)], spacing: 10) {
            ForEach(Array(metrics.enumerated()), id: \.offset) { _, metric in
                VStack(alignment: .leading, spacing: 4) {
                    Text(metric.label)
                        .font(.caption)
                        .foregroundStyle(CloudlessTheme.inkSecondary)
                    Text(metric.value)
                        .font(.system(.title3, weight: .semibold).monospacedDigit())
                        .foregroundStyle(CloudlessTheme.inkPrimary)
                    if let delta = metric.delta, !delta.isEmpty {
                        Text(delta)
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(CloudlessTheme.accent)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
                .background(CloudlessTheme.canvas)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(CloudlessTheme.hairline, lineWidth: 1)
                )
            }
        }
    }

    private var tableView: some View {
        ViewThatFits(in: .horizontal) {
            tableGrid(expand: true)
            ScrollView(.horizontal, showsIndicators: true) {
                tableGrid(expand: false)
            }
        }
    }

    private func tableGrid(expand: Bool) -> some View {
        let labels = spec.labels ?? []
        let allSeries = Array((spec.series ?? []).enumerated())
        return Grid(alignment: .leading, horizontalSpacing: 12, verticalSpacing: 0) {
            GridRow {
                Text("Item")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(CloudlessTheme.inkSecondary)
                    .fixedSize(horizontal: true, vertical: false)
                    .frame(maxWidth: expand ? .infinity : nil, alignment: .leading)
                ForEach(allSeries, id: \.offset) { _, s in
                    Text(s.name)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(CloudlessTheme.inkSecondary)
                        .fixedSize(horizontal: true, vertical: false)
                        .frame(minWidth: 56, alignment: .trailing)
                        .gridColumnAlignment(.trailing)
                }
            }
            .padding(.vertical, 6)
            Divider()
            ForEach(Array(labels.enumerated()), id: \.offset) { idx, label in
                GridRow {
                    Text(label)
                        .font(.caption)
                        .foregroundStyle(CloudlessTheme.inkPrimary)
                        .fixedSize(horizontal: true, vertical: false)
                        .frame(maxWidth: expand ? .infinity : nil, alignment: .leading)
                    ForEach(allSeries, id: \.offset) { _, s in
                        Text(s.tableValue(at: idx))
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CloudlessTheme.inkPrimary)
                            .fixedSize(horizontal: true, vertical: false)
                            .frame(minWidth: 56, alignment: .trailing)
                    }
                }
                .padding(.vertical, 5)
                if idx < labels.count - 1 {
                    Divider().opacity(0.5)
                }
            }
        }
    }
}
