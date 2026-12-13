import SwiftUI

public struct SettingsView: View {
    @Bindable var vm: CloudlessViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private let limitOptions: [(label: String, gb: Int?)] = [
        ("4 GB", 4),
        ("8 GB", 8),
        ("16 GB", 16),
        ("Unlimited", nil),
    ]

    public init(vm: CloudlessViewModel) {
        self.vm = vm
    }

    public var body: some View {
        NavigationStack {
            SettingsList {
                modelsSection
                picturesSection
                storageSection
                webSection
                appearanceSection
                deviceSection
            }
            .safeAreaInset(edge: .bottom) {
                if vm.settingsSaveFailed {
                    HStack {
                        Text("Settings apply for this session only. Free up space and retry.")
                            .font(.callout)
                        Spacer()
                        Button("Retry") { vm.retrySettingsSave() }
                            .buttonStyle(.bordered)
                    }
                    .padding()
                    .background(.regularMaterial)
                }
            }
            .navigationTitle("Settings")
            .inlineNavigationTitle()
            .toolbar {
                ToolbarItem(placement: .settingsDone) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 560, idealWidth: 640, minHeight: 620, idealHeight: 760)
        #endif
    }

    private var modelsSection: some View {
        Section {
            ForEach(MobileCatalog.all) { model in
                modelRow(model)
            }
        } header: {
            Text("Local models").textCase(nil)
        } footer: {
            Text("Every weight downloads from a pinned 40-character Hugging Face commit and is verified against its SHA-256 digest before loading.")
        }
    }

    private func modelRow(_ model: MobileModelDefinition) -> some View {
        let isInstalled = vm.installedModelIDs.contains(model.id)
        let badge = MobileCatalog.recommendationLabel(for: model.id, ramGB: vm.hardware.totalMemoryGB)
        let download = vm.activeDownloads[model.id]
        let fitsRam = vm.hardware.totalMemoryGB >= model.minRamGB

        return VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                RoleGlyph(role: model.role, size: 15)
                    .padding(.top, 2)

                VStack(alignment: .leading, spacing: 3) {
                    if let badge {
                        ViewThatFits(in: .horizontal) {
                            HStack(spacing: 6) {
                                Text(model.displayName)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CloudlessTheme.inkPrimary)
                                    .fixedSize(horizontal: true, vertical: false)
                                recommendedBadge(badge, singleLine: true)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            VStack(alignment: .leading, spacing: 4) {
                                Text(model.displayName)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CloudlessTheme.inkPrimary)
                                recommendedBadge(badge, singleLine: true)
                                    .fixedSize(horizontal: true, vertical: false)
                            }
                            VStack(alignment: .leading, spacing: 4) {
                                Text(model.displayName)
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(CloudlessTheme.inkPrimary)
                                recommendedBadge(badge, singleLine: false)
                            }
                        }
                    } else {
                        Text(model.displayName)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(CloudlessTheme.inkPrimary)
                    }

                    Text(model.tagline)
                        .font(.caption)
                        .foregroundStyle(CloudlessTheme.inkSecondary)

                    VStack(alignment: .leading, spacing: 3) {
                        Text("\(model.parameterLabel) / \(model.quantization) / \(model.formattedSize)")
                        if !fitsRam {
                            Text("Needs \(model.minRamGB) GB RAM")
                                .foregroundStyle(CloudlessTheme.warningText)
                        }
                    }
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(CloudlessTheme.inkMuted)
                }

                Spacer(minLength: 8)

                if isInstalled {
                    Button(role: .destructive) {
                        vm.deleteModel(model)
                    } label: {
                        Image(systemName: "trash")
                            .font(.subheadline)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Delete \(model.displayName)")
                } else if download != nil && !dynamicTypeSize.isAccessibilitySize {
                    Button("Pause") {
                        vm.cancelDownload(model)
                    }
                    .font(.caption.weight(.medium))
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Pause \(model.displayName)")
                } else if download == nil && vm.pausedDownloads[model.id] != nil {
                    Button("Resume") { vm.startDownload(model) }
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Resume \(model.displayName)")
                } else if download == nil {
                    Button {
                        vm.startDownload(model)
                    } label: {
                        Image(systemName: "arrow.down.circle")
                            .font(.title3)
                            .foregroundStyle(CloudlessTheme.accent)
                            .frame(minWidth: 44, minHeight: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Download \(model.displayName)")
                }
            }

            if download == nil, let bytes = vm.pausedDownloads[model.id] {
                HStack {
                    Text("\(formatBytes(bytes)) saved, \(formatBytes(max(0, model.sizeBytes - bytes))) left")
                    Spacer()
                    Button("Delete partial", role: .destructive) { vm.discardDownload(model) }
                        .accessibilityLabel("Delete partial download for \(model.displayName)")
                }.font(.caption)
            }
            if let download {
                VStack(alignment: .leading, spacing: 4) {
                    ProgressView(value: download.fraction)
                        .accessibilityLabel("Downloading \(model.displayName)")
                        .tint(CloudlessTheme.accent)
                    HStack {
                        Text(download.phase == .verifying ? "Verifying SHA-256…" : "\(Int(download.fraction * 100))%")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(CloudlessTheme.inkSecondary)
                        Spacer()
                        // Checked every second, so a stalled download stops claiming its last speed.
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            if download.showsSpeed(at: context.date) {
                                let mbps = download.speedBytesPerSecond / 1_048_576.0
                                Text(String(format: "%.1f MB/s", mbps))
                                    .font(.caption2.monospacedDigit())
                                    .foregroundStyle(CloudlessTheme.inkMuted)
                            }
                        }
                    }
                    if dynamicTypeSize.isAccessibilitySize {
                        Button("Pause") {
                            vm.cancelDownload(model)
                        }
                        .font(.caption.weight(.medium))
                        .buttonStyle(.borderless)
                        .accessibilityLabel("Pause \(model.displayName)")
                        .padding(.top, 2)
                    }
                }
            }

            if let err = vm.downloadErrors[model.id] {
                Text(err)
                    .font(.caption2)
                    .foregroundStyle(.red)
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private func recommendedBadge(_ text: String, singleLine: Bool) -> some View {
        let label = Text(text)
            .font(.caption2.weight(.medium))
            .foregroundStyle(CloudlessTheme.accent)
            .padding(.horizontal, 8)
            .padding(.vertical, 2)
            .background(CloudlessTheme.accent.opacity(0.12))
        if singleLine {
            label
                .lineLimit(1)
                .clipShape(Capsule())
        } else {
            label
                .lineLimit(nil)
                .fixedSize(horizontal: false, vertical: true)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
    }

    private var storageSection: some View {
        let usage = vm.storageUsage
        let totalStr = formatBytes(usage.limitBytes == nil ? usage.totalBytes : usage.modelStorageBytes)
        let freeStr = formatBytes(usage.freeDiskBytes)
        let limitRatio: Double = {
            guard let limit = usage.limitBytes, limit > 0 else { return 0 }
            return min(1.0, Double(usage.modelStorageBytes) / Double(limit))
        }()

        return Section("Storage") {
            VStack(alignment: .leading, spacing: 10) {
                if dynamicTypeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Text(totalStr)
                                .font(.title3.weight(.semibold).monospacedDigit())
                                .fixedSize(horizontal: true, vertical: false)
                            if let gb = vm.settings.storageLimitGB {
                                Text("of \(gb) GB model limit")
                                    .font(.caption)
                                    .foregroundStyle(CloudlessTheme.inkSecondary)
                            }
                        }
                        Text("\(freeStr) free")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CloudlessTheme.inkMuted)
                    }
                } else {
                    HStack(alignment: .firstTextBaseline) {
                        Text(totalStr)
                            .font(.title3.weight(.semibold).monospacedDigit())
                        if let gb = vm.settings.storageLimitGB {
                            Text("of \(gb) GB model limit")
                                .font(.caption)
                                .foregroundStyle(CloudlessTheme.inkSecondary)
                        }
                        Spacer()
                        Text("\(freeStr) free")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(CloudlessTheme.inkMuted)
                    }
                }

                if usage.limitBytes != nil {
                    ProgressView(value: limitRatio)
                        .tint(limitRatio > 0.85 ? CloudlessTheme.sunGold : CloudlessTheme.accent)
                }

                HStack {
                    Text("Models").font(.caption).foregroundStyle(CloudlessTheme.inkSecondary)
                    Spacer()
                    Text(formatBytes(usage.modelsBytes))
                        .font(.caption.monospacedDigit())
                        .fixedSize(horizontal: true, vertical: false)
                }
                if usage.downloadBytes > 0 {
                    HStack {
                        Text("Saved downloads").font(.caption).foregroundStyle(CloudlessTheme.inkSecondary)
                        Spacer()
                        Text(formatBytes(usage.downloadBytes)).font(.caption.monospacedDigit())
                    }
                }
                HStack {
                    Text("Chat history").font(.caption).foregroundStyle(CloudlessTheme.inkSecondary)
                    Spacer()
                    Text(formatBytes(usage.historyBytes))
                        .font(.caption.monospacedDigit())
                        .fixedSize(horizontal: true, vertical: false)
                }
                HStack {
                    Text("Temporary cache").font(.caption).foregroundStyle(CloudlessTheme.inkSecondary)
                    Spacer()
                    Text(formatBytes(usage.cacheBytes))
                        .font(.caption.monospacedDigit())
                        .fixedSize(horizontal: true, vertical: false)
                }
            }
            .padding(.vertical, 4)

            Picker("Storage limit", selection: Binding(
                get: { vm.settings.storageLimitGB ?? -1 },
                set: { newValue in
                    vm.updateSettings { $0.storageLimitGB = newValue < 0 ? nil : newValue }
                }
            )) {
                ForEach(limitOptions, id: \.label) { opt in
                    Text(opt.label).tag(opt.gb ?? -1)
                }
            }

            Button("Clean up temporary cache") {
                vm.clearCache()
            }
            .disabled(usage.cacheBytes == 0)
        }
        .textCase(nil)
    }

    private var picturesSection: some View {
        Section {
            switch vm.pictureSupport {
            case .available:
                LabeledContent("Picture engine", value: PictureMaker.engineName)
                LabeledContent("Status", value: "Ready, nothing to download")
            case .unavailable(let reason):
                Text(reason)
                    .font(.callout)
                    .foregroundStyle(CloudlessTheme.inkSecondary)
            }
        } header: {
            Text("Pictures").textCase(nil)
        } footer: {
            Text("Ask in plain words, such as \u{201C}draw a lighthouse at dusk\u{201D}. Image Playground opens with your idea so you can pick the picture you like. Pictures are made on this device and stay in the chat unless you share or save them.")
        }
    }

    private var webSection: some View {
        Section {
            Toggle("Automatic web search", isOn: Binding(
                get: { vm.settings.webSearchEnabled },
                set: { on in vm.updateSettings { $0.webSearchEnabled = on } }
            ))
            .tint(CloudlessTheme.accent)
        } header: {
            Text("Web").textCase(nil)
        } footer: {
            Text("When a question needs current facts, such as news, weather or events, Cloudless sends a short search query to DuckDuckGo and gives the results to the local model. Leave automatic search off to keep regular messages local. You can send an edited query once from the composer.")
        }
    }

    private var appearanceSection: some View {
        Section("Appearance") {
            Picker("Theme", selection: Binding(
                get: { vm.settings.appearance },
                set: { pref in vm.updateSettings { $0.appearance = pref } }
            )) {
                ForEach(AppearancePreference.allCases, id: \.self) { pref in
                    Text(pref.label).tag(pref)
                }
            }
            .pickerStyle(.segmented)
        }
        .textCase(nil)
    }

    private var deviceSection: some View {
        Section("This device") {
            LabeledContent("Engine", value: vm.hardware.engineLabel)
            LabeledContent("Memory", value: "\(vm.hardware.totalMemoryGB) GB")
            LabeledContent("Privacy", value: vm.settings.webSearchEnabled ? "Chats on device, no telemetry" : "Local only, no telemetry")
        }
        .textCase(nil)
    }
}

/// A plain list on iPhone and iPad. On the Mac a grouped form, which wraps section footers
/// instead of cutting them to one line.
private struct SettingsList<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        #if os(macOS)
        Form { content }
            .formStyle(.grouped)
        #else
        List { content }
        #endif
    }
}

private extension ToolbarItemPlacement {
    static var settingsDone: ToolbarItemPlacement {
        #if os(macOS)
        .confirmationAction
        #else
        .topBarTrailing
        #endif
    }
}
