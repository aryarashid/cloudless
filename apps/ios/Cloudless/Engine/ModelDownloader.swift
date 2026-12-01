import CryptoKit
import Foundation

public struct ModelDownloadProgress: Equatable, Sendable {
    public let modelId: String
    public let receivedBytes: Int64
    public let totalBytes: Int64
    public let speedBytesPerSecond: Double
    public let phase: Phase
    /// When this reading was taken. Progress only arrives while bytes do, so an old reading means a stall.
    public var updatedAt = Date()

    public enum Phase: Equatable, Sendable {
        case downloading
        case verifying
    }

    /// The speed is shown only while it is still true: bytes arrived within the last two seconds.
    public func showsSpeed(at now: Date) -> Bool {
        phase == .downloading && speedBytesPerSecond > 0 && now.timeIntervalSince(updatedAt) < 2
    }

    public var fraction: Double {
        guard totalBytes > 0 else { return 0 }
        return min(1.0, max(0.0, Double(receivedBytes) / Double(totalBytes)))
    }
}

public enum ModelDownloadError: LocalizedError {
    case insufficientDiskSpace(required: Int64, available: Int64)
    case storageLimitExceeded(limitGB: Int)
    case httpError(Int)
    case checksumMismatch(expected: String, actual: String)
    case cancelled

    public var errorDescription: String? {
        switch self {
        case .insufficientDiskSpace(let req, let avail):
            let r = formatBytes(req)
            let a = formatBytes(avail)
            return "Not enough free storage (\(r) needed, \(a) available)."
        case .storageLimitExceeded(let limitGB):
            return "Downloading this model would exceed your \(limitGB) GB Cloudless storage limit. Raise the cap or remove another model in Settings."
        case .httpError(let code):
            return "Download failed with HTTP \(code)."
        case .checksumMismatch:
            return "SHA-256 verification failed. The download was discarded."
        case .cancelled:
            return "Download cancelled."
        }
    }
}

/// Measures download speed from the running byte count, about four times a second.
struct DownloadSpeedSampler {
    private var time: Date
    private var bytes: Int64 = 0
    private var lastSpeed: Double = 0

    init(start: Date = Date()) {
        time = start
    }

    /// The speed to report for a progress update at `now`. Between samples this is the last
    /// reading. Reporting zero there made the speed label blink.
    mutating func speed(totalBytesWritten: Int64, now: Date = Date()) -> Double {
        let dt = now.timeIntervalSince(time)
        guard dt >= 0.25 else { return lastSpeed }
        lastSpeed = Double(max(0, totalBytesWritten - bytes)) / dt
        time = now
        bytes = totalBytesWritten
        return lastSpeed
    }
}

public final class ModelDownloader: NSObject, URLSessionDownloadDelegate {
    private let store: ChatStore
    private var session: URLSession!
    private var activeTasks: [UUID: URLSessionDownloadTask] = [:]
    private var activeAttemptByModel: [String: UUID] = [:]
    private var cancelledAttempts: Set<UUID> = []
    private var reservedBytesByAttempt: [UUID: Int64] = [:]
    private var continuations: [Int: CheckedContinuation<URL, Error>] = [:]
    private var progressHandlers: [Int: @Sendable (ModelDownloadProgress) -> Void] = [:]
    private var attemptByTaskID: [Int: (attemptID: UUID, model: MobileModelDefinition)] = [:]
    private var lastSample: [Int: DownloadSpeedSampler] = [:]
    private let lock = NSLock()

    public init(store: ChatStore) {
        self.store = store
        super.init()
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = true
        config.timeoutIntervalForRequest = 60
        config.timeoutIntervalForResource = 24 * 3600
        self.session = URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }

    public func download(
        _ model: MobileModelDefinition,
        attemptID: UUID = UUID(),
        storageLimitGB: Int?,
        onProgress: @escaping @Sendable (ModelDownloadProgress) -> Void
    ) async throws -> URL {
        // Atomically check capacity including already-reserved bytes from concurrent downloads.
        try reserveCapacity(model: model, attemptID: attemptID, storageLimitGB: storageLimitGB)
        defer { releaseReservation(attemptID: attemptID, modelId: model.id) }

        let tempFileURL: URL = try await withCheckedThrowingContinuation { continuation in
            var request = URLRequest(url: model.downloadURL)
            request.setValue("Cloudless-iOS/1.0", forHTTPHeaderField: "User-Agent")
            let task = session.downloadTask(with: request)
            lock.lock()
            if cancelledAttempts.contains(attemptID) {
                lock.unlock()
                continuation.resume(throwing: ModelDownloadError.cancelled)
                return
            }
            activeTasks[attemptID] = task
            activeAttemptByModel[model.id] = attemptID
            continuations[task.taskIdentifier] = continuation
            progressHandlers[task.taskIdentifier] = onProgress
            attemptByTaskID[task.taskIdentifier] = (attemptID, model)
            lastSample[task.taskIdentifier] = DownloadSpeedSampler()
            lock.unlock()
            task.resume()
        }

        defer { try? FileManager.default.removeItem(at: tempFileURL) }

        if isCancelled(attemptID) {
            throw ModelDownloadError.cancelled
        }

        onProgress(ModelDownloadProgress(
            modelId: model.id,
            receivedBytes: model.sizeBytes,
            totalBytes: model.sizeBytes,
            speedBytesPerSecond: 0,
            phase: .verifying
        ))

        let actualHash = try Self.sha256Hex(of: tempFileURL) { [weak self] in
            self?.isCancelled(attemptID) == true || Task.isCancelled
        }
        if isCancelled(attemptID) || Task.isCancelled {
            throw ModelDownloadError.cancelled
        }
        if actualHash != model.sha256.lowercased() {
            throw ModelDownloadError.checksumMismatch(expected: model.sha256, actual: actualHash)
        }

        let destination = store.modelFileURL(for: model)
        let fm = FileManager.default
        try fm.createDirectory(at: store.modelsDirectory, withIntermediateDirectories: true)

        // Final cancellation gate immediately before atomic publication.
        if isCancelled(attemptID) || Task.isCancelled {
            throw ModelDownloadError.cancelled
        }
        if fm.fileExists(atPath: destination.path) {
            try fm.removeItem(at: destination)
        }
        try fm.moveItem(at: tempFileURL, to: destination)
        var mutableDest = destination
        var vals = URLResourceValues()
        vals.isExcludedFromBackup = true
        try? mutableDest.setResourceValues(vals)
        return destination
    }

    public func cancel(attemptID: UUID) {
        lock.lock()
        cancelledAttempts.insert(attemptID)
        let task = activeTasks.removeValue(forKey: attemptID)
        for (modelId, activeID) in activeAttemptByModel where activeID == attemptID {
            activeAttemptByModel.removeValue(forKey: modelId)
        }
        lock.unlock()
        task?.cancel()
    }

    public func activeStagingFilenames() -> Set<String> {
        lock.lock()
        defer { lock.unlock() }
        return Set(activeAttemptByModel.map { (modelId, attemptID) in
            "\(modelId)-\(attemptID.uuidString).part"
        })
    }

    private func isCancelled(_ attemptID: UUID) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return cancelledAttempts.contains(attemptID)
    }

    private func reserveCapacity(model: MobileModelDefinition, attemptID: UUID, storageLimitGB: Int?) throws {
        lock.lock()
        defer { lock.unlock() }
        let usage = store.storageUsage(limitGB: storageLimitGB)
        let alreadyReserved = reservedBytesByAttempt.values.reduce(0, +)
        let requiredWithHeadroom = alreadyReserved + model.sizeBytes + 512 * 1024 * 1024
        if usage.freeDiskBytes > 0 && usage.freeDiskBytes < requiredWithHeadroom {
            throw ModelDownloadError.insufficientDiskSpace(required: requiredWithHeadroom, available: usage.freeDiskBytes)
        }
        if let limitGB = storageLimitGB {
            let limitBytes = Int64(limitGB) * 1_073_741_824
            if usage.modelsBytes + alreadyReserved + model.sizeBytes > limitBytes {
                throw ModelDownloadError.storageLimitExceeded(limitGB: limitGB)
            }
        }
        reservedBytesByAttempt[attemptID] = model.sizeBytes
    }

    private func releaseReservation(attemptID: UUID, modelId: String) {
        lock.lock()
        reservedBytesByAttempt.removeValue(forKey: attemptID)
        activeTasks.removeValue(forKey: attemptID)
        if activeAttemptByModel[modelId] == attemptID {
            activeAttemptByModel.removeValue(forKey: modelId)
        }
        cancelledAttempts.remove(attemptID)
        lock.unlock()
    }

    public static func sha256Hex(of fileURL: URL, shouldCancel: () -> Bool = { false }) throws -> String {
        let handle = try FileHandle(forReadingFrom: fileURL)
        defer { try? handle.close() }
        var hasher = SHA256()
        let chunkSize = 1024 * 1024
        while true {
            if shouldCancel() { throw ModelDownloadError.cancelled }
            let chunk = try handle.read(upToCount: chunkSize) ?? Data()
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }

    // MARK: URLSessionDownloadDelegate

    public func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        lock.lock()
        let handler = progressHandlers[downloadTask.taskIdentifier]
        let info = attemptByTaskID[downloadTask.taskIdentifier]
        let speed = lastSample[downloadTask.taskIdentifier]?.speed(totalBytesWritten: totalBytesWritten) ?? 0
        let cancelled = info.map { cancelledAttempts.contains($0.attemptID) } ?? true
        lock.unlock()

        guard !cancelled, let handler, let model = info?.model else { return }
        let total = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : model.sizeBytes
        handler(ModelDownloadProgress(
            modelId: model.id,
            receivedBytes: totalBytesWritten,
            totalBytes: total,
            speedBytesPerSecond: speed,
            phase: .downloading
        ))
    }

    public func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        lock.lock()
        let info = attemptByTaskID.removeValue(forKey: downloadTask.taskIdentifier)
        let continuation = continuations.removeValue(forKey: downloadTask.taskIdentifier)
        progressHandlers.removeValue(forKey: downloadTask.taskIdentifier)
        lastSample.removeValue(forKey: downloadTask.taskIdentifier)
        if let info { activeTasks.removeValue(forKey: info.attemptID) }
        let cancelled = info.map { cancelledAttempts.contains($0.attemptID) } ?? false
        lock.unlock()

        if cancelled {
            continuation?.resume(throwing: ModelDownloadError.cancelled)
            return
        }

        if let http = downloadTask.response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            continuation?.resume(throwing: ModelDownloadError.httpError(http.statusCode))
            return
        }

        let uniqueName = "\(info?.model.id ?? "model")-\(info?.attemptID.uuidString ?? UUID().uuidString).part"
        let staging = store.cacheDirectory.appendingPathComponent(uniqueName)
        do {
            let fm = FileManager.default
            try fm.createDirectory(at: store.cacheDirectory, withIntermediateDirectories: true)
            if fm.fileExists(atPath: staging.path) { try fm.removeItem(at: staging) }
            try fm.moveItem(at: location, to: staging)
            continuation?.resume(returning: staging)
        } catch {
            continuation?.resume(throwing: error)
        }
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error else { return }
        lock.lock()
        let info = attemptByTaskID.removeValue(forKey: task.taskIdentifier)
        let continuation = continuations.removeValue(forKey: task.taskIdentifier)
        progressHandlers.removeValue(forKey: task.taskIdentifier)
        lastSample.removeValue(forKey: task.taskIdentifier)
        if let info { activeTasks.removeValue(forKey: info.attemptID) }
        lock.unlock()

        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            continuation?.resume(throwing: ModelDownloadError.cancelled)
        } else {
            continuation?.resume(throwing: error)
        }
    }
}
