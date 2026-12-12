import Foundation

public struct StorageUsageSnapshot: Sendable {
    public let modelsBytes: Int64
    public let historyBytes: Int64
    public let cacheBytes: Int64
    public let downloadBytes: Int64
    public let limitBytes: Int64?
    public let freeDiskBytes: Int64

    public var modelStorageBytes: Int64 { modelsBytes + downloadBytes }
    public var totalBytes: Int64 { modelStorageBytes + historyBytes + cacheBytes }
}

public final class ChatStore {
    public let baseDirectory: URL
    public let modelsDirectory: URL
    public let cacheDirectory: URL
    /// Pictures made on this device, one PNG per reply.
    public let picturesDirectory: URL
    var downloadsDirectory: URL { baseDirectory.appendingPathComponent("Downloads", isDirectory: true) }

    func partialFile(_ model: MobileModelDefinition) -> URL {
        downloadsDirectory.appendingPathComponent("\(model.id)-\(model.hfRevision)-\(model.sha256).download")
    }

    func partialBytes(_ model: MobileModelDefinition) -> Int64 { fileSize(partialFile(model)) }

    func removeObsoleteDownloads(for models: [MobileModelDefinition]) {
        let supported = Set(models.map { partialFile($0).lastPathComponent })
        let files = (try? FileManager.default.contentsOfDirectory(at: downloadsDirectory, includingPropertiesForKeys: nil)) ?? []
        for file in files where file.pathExtension == "download" && !supported.contains(file.lastPathComponent) {
            try? FileManager.default.removeItem(at: file)
        }
    }

    private let conversationsFile: URL
    private let settingsFile: URL

    public struct PersistedSettings: Codable, Equatable, Sendable {
        public var appearance: AppearancePreference = .system
        public var storageLimitGB: Int? = 8
        /// Automatic searches require an explicit choice in this version.
        public var webSearchEnabled: Bool = false

        enum CodingKeys: String, CodingKey {
            case appearance, storageLimitGB
            case webSearchEnabled = "automaticWebSearch"
        }

        public init() {}

        // Settings saved before a field existed still load, with that field at its default.
        public init(from decoder: Decoder) throws {
            let container = try decoder.container(keyedBy: CodingKeys.self)
            appearance = try container.decodeIfPresent(AppearancePreference.self, forKey: .appearance) ?? .system
            // Unlimited is saved as no key, so a missing limit stays unlimited, as it always has.
            storageLimitGB = try container.decodeIfPresent(Int.self, forKey: .storageLimitGB)
            webSearchEnabled = try container.decodeIfPresent(Bool.self, forKey: .webSearchEnabled) ?? false
        }
    }

    public init(baseDirectory: URL? = nil, cacheDirectory: URL? = nil) {
        let root: URL
        if let baseDirectory {
            root = baseDirectory
        } else {
            let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            root = appSupport.appendingPathComponent("Cloudless", isDirectory: true)
        }
        let cacheRoot: URL
        if let cacheDirectory {
            cacheRoot = cacheDirectory
        } else if baseDirectory != nil {
            cacheRoot = root.appendingPathComponent("Caches", isDirectory: true)
        } else {
            let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first!
            cacheRoot = caches.appendingPathComponent("Cloudless", isDirectory: true)
        }
        self.baseDirectory = root
        self.modelsDirectory = root.appendingPathComponent("Models", isDirectory: true)
        self.cacheDirectory = cacheRoot
        self.picturesDirectory = root.appendingPathComponent("Pictures", isDirectory: true)
        self.conversationsFile = root.appendingPathComponent("conversations.json")
        self.settingsFile = root.appendingPathComponent("settings.json")
        ensureDirectories()
        // A terminated download can leave its staging file in our persistent cache.
        let cachedFiles = (try? FileManager.default.contentsOfDirectory(at: self.cacheDirectory, includingPropertiesForKeys: [.isRegularFileKey])) ?? []
        for file in cachedFiles where file.pathExtension == "part" {
            if (try? file.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }

    private func ensureDirectories() {
        let fm = FileManager.default
        try? fm.createDirectory(at: baseDirectory, withIntermediateDirectories: true)
        try? fm.createDirectory(at: modelsDirectory, withIntermediateDirectories: true)
        try? fm.createDirectory(at: downloadsDirectory, withIntermediateDirectories: true)
        try? fm.createDirectory(at: cacheDirectory, withIntermediateDirectories: true)
        try? fm.createDirectory(at: picturesDirectory, withIntermediateDirectories: true)
        // Exclude local chats and multi-GB redownloadable weights from iCloud Backup
        // so everything stays strictly on this device.
        excludeFromBackup(baseDirectory)
        excludeFromBackup(modelsDirectory)
    }

    private func excludeFromBackup(_ url: URL) {
        var mutableURL = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? mutableURL.setResourceValues(values)
    }

    public func loadConversations() -> [Conversation] {
        guard let data = try? Data(contentsOf: conversationsFile) else { return [] }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        do {
            return try decoder.decode([Conversation].self, from: data)
        } catch {
            // An unreadable file would be overwritten by the next save. Keep it so history can be recovered.
            preserveCorruptFile(conversationsFile)
            return []
        }
    }

    private func preserveCorruptFile(_ file: URL) {
        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        let backup = baseDirectory.appendingPathComponent("conversations.corrupt-\(stamp).json")
        try? FileManager.default.moveItem(at: file, to: backup)
    }

    public func saveConversations(_ conversations: [Conversation]) throws {
        ensureDirectories()
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let data = try encoder.encode(conversations)
        try data.write(to: conversationsFile, options: .atomic)
        excludeFromBackup(conversationsFile)
    }

    /// Portable phone archive. Dates use Unix milliseconds and picture bytes are embedded by name.
    private struct Archive: Codable {
        let format: String
        let version: Int
        let conversations: [Conversation]
        let pictures: [String: Data]
    }
    public static let maximumArchiveBytes = 64 * 1024 * 1024

    public func exportArchive(_ conversations: [Conversation], pendingPictures: [String: Data] = [:]) throws -> Data {
        var pictures: [String: Data] = [:]
        var bytes = 0
        for name in Set(conversations.flatMap { $0.messages.compactMap(\.pictureFile) }) {
            guard let url = pictureURL(named: name) else { throw CocoaError(.fileReadCorruptFile) }
            let size: Int
            if let data = pendingPictures[name] { size = data.count }
            else { size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0 }
            bytes += size
            guard bytes <= Self.maximumArchiveBytes * 3 / 4 else { throw ArchiveError.tooLarge }
            pictures[name] = try pendingPictures[name] ?? Data(contentsOf: url)
        }
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .millisecondsSince1970
        let data = try encoder.encode(Archive(format: "cloudless-chats", version: 1, conversations: conversations, pictures: pictures))
        guard data.count <= Self.maximumArchiveBytes else { throw ArchiveError.tooLarge }
        return data
    }

    /// Restore missing conversations only. Import creates new picture files and never overwrites existing files.
    public func restoreArchive(_ data: Data, into current: [Conversation]) throws -> [Conversation] {
        guard data.count <= Self.maximumArchiveBytes else { throw ArchiveError.tooLarge }
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .millisecondsSince1970
        let archive = try decoder.decode(Archive.self, from: data)
        guard archive.format == "cloudless-chats", archive.version == 1 else { throw ArchiveError.badFormat }
        var known = Set(current.map(\.id))
        var added: [Conversation] = []
        var newFiles: [String: URL] = [:]
        do {
            for var chat in archive.conversations where known.insert(chat.id).inserted {
                for i in chat.messages.indices {
                    chat.messages[i].sources = chat.messages[i].sources?.filter {
                        ["https", "http"].contains(URL(string: $0.url)?.scheme?.lowercased() ?? "")
                    }
                    if let name = chat.messages[i].pictureFile {
                        if let existing = newFiles[name] {
                            chat.messages[i].pictureFile = existing.lastPathComponent
                            continue
                        }
                        guard pictureURL(named: name) != nil, let bytes = archive.pictures[name], !bytes.isEmpty else {
                            throw ArchiveError.badFormat
                        }
                        let saved = try savePicture(bytes, for: UUID(), fileExtension: (name as NSString).pathExtension)
                        newFiles[name] = picturesDirectory.appendingPathComponent(saved)
                        chat.messages[i].pictureFile = saved
                    }
                }
                added.append(chat)
            }
            if !added.isEmpty { try saveConversations(added + current) }
        } catch {
            for file in newFiles.values { try? FileManager.default.removeItem(at: file) }
            throw error
        }
        return added
    }

    public enum ArchiveError: LocalizedError {
        case tooLarge, badFormat
        public var errorDescription: String? {
            switch self {
            case .tooLarge: return "This archive exceeds 64 MB. Export individual chats to smaller files."
            case .badFormat: return "This file is not a supported Cloudless chat archive."
            }
        }
    }

    public func loadSettings() -> PersistedSettings {
        guard let data = try? Data(contentsOf: settingsFile),
              let decoded = try? JSONDecoder().decode(PersistedSettings.self, from: data) else {
            return PersistedSettings()
        }
        return decoded
    }

    @discardableResult
    public func saveSettings(_ settings: PersistedSettings) -> Bool {
        ensureDirectories()
        do {
            try JSONEncoder().encode(settings).write(to: settingsFile, options: .atomic)
            excludeFromBackup(settingsFile)
            return true
        } catch {
            return false
        }
    }

    public func search(conversations: [Conversation], query: String) -> [Conversation] {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return conversations }
        return conversations.filter { conv in
            if conv.title.lowercased().contains(trimmed) { return true }
            return conv.messages.contains { $0.content.lowercased().contains(trimmed) }
        }
    }

    public func modelFileURL(for model: MobileModelDefinition) -> URL {
        modelsDirectory.appendingPathComponent(model.hfFile)
    }

    public func isModelInstalled(_ model: MobileModelDefinition) -> Bool {
        let path = modelFileURL(for: model).path
        guard FileManager.default.fileExists(atPath: path),
              let attrs = try? FileManager.default.attributesOfItem(atPath: path),
              let size = attrs[.size] as? Int64 else {
            return false
        }
        return size > 0
    }

    public func installedModelIDs() -> [String] {
        MobileCatalog.all.filter { isModelInstalled($0) }.map(\.id)
    }

    public func deleteModel(_ model: MobileModelDefinition) throws {
        let url = modelFileURL(for: model)
        if FileManager.default.fileExists(atPath: url.path) {
            try FileManager.default.removeItem(at: url)
        }
    }

    public func clearCache(excluding protectedNames: Set<String> = []) {
        let fm = FileManager.default
        if let items = try? fm.contentsOfDirectory(at: cacheDirectory, includingPropertiesForKeys: nil) {
            for item in items {
                if protectedNames.contains(item.lastPathComponent) { continue }
                try? fm.removeItem(at: item)
            }
        }
    }

    public func storageUsage(limitGB: Int?) -> StorageUsageSnapshot {
        let models = directorySize(modelsDirectory)
        let cache = directorySize(cacheDirectory)
        let history = fileSize(conversationsFile) + fileSize(settingsFile) + directorySize(picturesDirectory)
        let free = DeviceHardwareInfo.current().freeDiskBytes
        let limit = limitGB.map { Int64($0) * 1_073_741_824 }
        return StorageUsageSnapshot(
            modelsBytes: models,
            historyBytes: history,
            cacheBytes: cache,
            downloadBytes: directorySize(downloadsDirectory),
            limitBytes: limit,
            freeDiskBytes: free
        )
    }

    private func fileSize(_ url: URL) -> Int64 {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
              let size = attrs[.size] as? Int64 else { return 0 }
        return size
    }

    private func directorySize(_ dir: URL) -> Int64 {
        let fm = FileManager.default
        guard let enumerator = fm.enumerator(at: dir, includingPropertiesForKeys: [.fileSizeKey]) else { return 0 }
        var total: Int64 = 0
        for case let url as URL in enumerator {
            if let values = try? url.resourceValues(forKeys: [.fileSizeKey]),
               let size = values.fileSize {
                total += Int64(size)
            }
        }
        return total
    }

    /// The file behind a reply's picture. Only a plain file name inside the Pictures folder is accepted.
    public func pictureURL(named name: String) -> URL? {
        guard !name.isEmpty, !name.hasPrefix("."), !name.contains("/"), !name.contains("\\") else { return nil }
        return picturesDirectory.appendingPathComponent(name)
    }

    /// Saves a picture for a reply and returns its file name.
    public func savePicture(_ data: Data, for messageID: UUID, fileExtension: String = "png") throws -> String {
        let name = pictureName(for: messageID, fileExtension: fileExtension)
        try persistPicture(data, named: name)
        return name
    }

    func pictureName(for messageID: UUID, fileExtension: String) -> String {
        // Image Playground hands back HEIC or PNG; keep its own type. Only plain letters are kept.
        let ext = fileExtension.lowercased().filter { $0.isLetter || $0.isNumber }
        return "\(messageID.uuidString).\(ext.isEmpty || ext.count > 5 ? "png" : ext)"
    }

    func persistPicture(_ data: Data, named name: String) throws {
        ensureDirectories()
        guard let url = pictureURL(named: name) else { throw ArchiveError.badFormat }
        try data.write(to: url, options: .atomic)
    }

    /// Removes the pictures these messages made.
    public func deletePictures(of messages: [ChatMessage]) {
        for name in messages.compactMap(\.pictureFile) {
            if let url = pictureURL(named: name) { try? FileManager.default.removeItem(at: url) }
        }
    }

    public static func makeTitle(from firstPrompt: String) -> String {
        let cleaned = firstPrompt
            .replacingOccurrences(of: "\n", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return "New chat" }
        if cleaned.count <= 44 { return cleaned }
        let idx = cleaned.index(cleaned.startIndex, offsetBy: 44)
        let slice = String(cleaned[..<idx])
        if let lastSpace = slice.lastIndex(of: " "), lastSpace > slice.startIndex {
            return String(slice[..<lastSpace]) + "…"
        }
        return slice + "…"
    }
}
