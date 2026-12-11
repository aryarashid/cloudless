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
    case invalidRange
    case alreadyDownloading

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
            return "Download paused."
        case .invalidRange:
            return "The server returned an unexpected model size or byte range. Resume to try again."
        case .alreadyDownloading:
            return "This model is already downloading."
        }
    }
}

/// Measures download speed from the running byte count, about four times a second.
struct DownloadSpeedSampler {
    private var time: Date
    private var bytes: Int64 = 0
    private var lastSpeed: Double = 0

    init(start: Date = Date(), bytes: Int64 = 0) {
        time = start
        self.bytes = bytes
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

public final class ModelDownloader: @unchecked Sendable {
    private let store: ChatStore
    private let configuration: URLSessionConfiguration
    private var active: [UUID: MobileModelDefinition] = [:]
    private var tasks: [UUID: URLSessionTask] = [:]
    private var paused: Set<UUID> = []
    private let lock = NSLock()

    public init(store: ChatStore, configuration: URLSessionConfiguration = .ephemeral) {
        self.store = store
        self.configuration = configuration
    }

    public func discardPartial(_ model: MobileModelDefinition) throws {
        try lock.withLock {
            guard !active.values.contains(where: { $0.id == model.id }) else { throw ModelDownloadError.alreadyDownloading }
            let file = store.partialFile(model)
            if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
        }
    }

    private func reserve(_ model: MobileModelDefinition, _ attempt: UUID, _ limitGB: Int?) throws {
        try lock.withLock {
            guard !active.values.contains(where: { $0.id == model.id }) else { throw ModelDownloadError.alreadyDownloading }
            let usage = store.storageUsage(limitGB: limitGB)
            let files = try FileManager.default.contentsOfDirectory(at: store.downloadsDirectory, includingPropertiesForKeys: [.fileSizeKey])
            let lengths = Dictionary(uniqueKeysWithValues: try files.map { ($0.lastPathComponent, Int64(try $0.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0)) })
            let remaining = (Array(active.values) + [model]).reduce(Int64(0)) { total, item in
                total + max(0, item.sizeBytes - (lengths[store.partialFile(item).lastPathComponent] ?? 0))
            }
            let required = remaining + 512 * 1024 * 1024
            if usage.freeDiskBytes > 0 && usage.freeDiskBytes < required {
                throw ModelDownloadError.insufficientDiskSpace(required: required, available: usage.freeDiskBytes)
            }
            if let limitGB, usage.modelsBytes + lengths.values.reduce(0, +) + remaining > Int64(limitGB) * 1_073_741_824 {
                throw ModelDownloadError.storageLimitExceeded(limitGB: limitGB)
            }
            active[attempt] = model
        }
    }

    public func cancel(attemptID: UUID) {
        let task = lock.withLock {
            paused.insert(attemptID)
            return tasks[attemptID]
        }
        task?.cancel()
    }

    public func download(_ model: MobileModelDefinition, attemptID: UUID = UUID(), storageLimitGB: Int?,
                         onProgress: @escaping @Sendable (ModelDownloadProgress) -> Void) async throws -> URL {
        defer {
            lock.withLock {
                active[attemptID] = nil
                tasks[attemptID] = nil
                paused.remove(attemptID)
            }
        }
        try reserve(model, attemptID, storageLimitGB)
        return try await withTaskCancellationHandler {
            let partial = store.partialFile(model)
            if store.partialBytes(model) > model.sizeBytes { try FileManager.default.removeItem(at: partial) }
            var useRange = true
            while store.partialBytes(model) < model.sizeBytes {
                try checkPaused(attemptID)
                let offset = useRange ? store.partialBytes(model) : 0
                var request = URLRequest(url: model.downloadURL)
                request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
                request.setValue("Cloudless-iOS/1.0", forHTTPHeaderField: "User-Agent")
                if offset > 0 { request.setValue("bytes=\(offset)-", forHTTPHeaderField: "Range") }
                do {
                    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                        let transfer = ModelTransfer(model: model, file: partial, offset: offset, onProgress: onProgress, continuation: continuation)
                        let session = URLSession(configuration: configuration, delegate: transfer, delegateQueue: nil)
                        let task = session.dataTask(with: request)
                        let shouldPause = lock.withLock {
                            tasks[attemptID] = task
                            return paused.contains(attemptID)
                        }
                        if shouldPause { task.cancel() } else { task.resume() }
                    }
                    useRange = true
                } catch ModelDownloadError.httpError(416) where offset > 0 {
                    useRange = false
                } catch {
                    try checkPaused(attemptID)
                    throw error
                }
            }
            try checkPaused(attemptID)
            onProgress(ModelDownloadProgress(modelId: model.id, receivedBytes: model.sizeBytes, totalBytes: model.sizeBytes,
                                              speedBytesPerSecond: 0, phase: .verifying))
            let hash = try Self.sha256Hex(of: partial) { self.lock.withLock { self.paused.contains(attemptID) } || Task.isCancelled }
            if hash != model.sha256.lowercased() {
                try FileManager.default.removeItem(at: partial)
                throw ModelDownloadError.checksumMismatch(expected: model.sha256, actual: hash)
            }
            let destination = store.modelFileURL(for: model)
            try lock.withLock {
                guard !paused.contains(attemptID), !Task.isCancelled else { throw ModelDownloadError.cancelled }
                guard rename(partial.path, destination.path) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
            }
            return destination
        } onCancel: {
            self.cancel(attemptID: attemptID)
        }
    }

    private func checkPaused(_ attempt: UUID) throws {
        if Task.isCancelled || lock.withLock({ paused.contains(attempt) }) { throw ModelDownloadError.cancelled }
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

}

// URLSession serializes callbacks on its delegate queue. Stream directly to the app's private file
// so bytes already received survive suspension, termination and connectivity loss.
private final class ModelTransfer: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    let model: MobileModelDefinition
    let file: URL
    let offset: Int64
    let onProgress: @Sendable (ModelDownloadProgress) -> Void
    let continuation: CheckedContinuation<Void, Error>
    var handle: FileHandle?
    var received: Int64 = 0
    var limit: Int64 = 0
    var failure: Error?
    var sampler: DownloadSpeedSampler
    var lastReport = Date.distantPast

    init(model: MobileModelDefinition, file: URL, offset: Int64, onProgress: @escaping @Sendable (ModelDownloadProgress) -> Void,
         continuation: CheckedContinuation<Void, Error>) {
        self.model = model
        self.file = file
        self.offset = offset
        self.onProgress = onProgress
        self.continuation = continuation
        self.sampler = DownloadSpeedSampler(bytes: offset)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse,
                    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        do {
            guard let http = response as? HTTPURLResponse else { throw ModelDownloadError.invalidRange }
            switch http.statusCode {
            case 200:
                received = 0
                limit = model.sizeBytes
            case 206:
                let range = (http.value(forHTTPHeaderField: "Content-Range") ?? "").split(separator: " ")
                let bounds = range.last?.split(separator: "/")
                let positions = bounds?.first?.split(separator: "-")
                guard range.count == 2, range.first == "bytes", bounds?.count == 2, bounds?.last.flatMap({ Int64($0) }) == model.sizeBytes,
                      positions?.count == 2, positions?.first.flatMap({ Int64($0) }) == offset,
                      let end = positions?.last.flatMap({ Int64($0) }), end >= offset, end < model.sizeBytes else {
                    throw ModelDownloadError.invalidRange
                }
                received = offset
                limit = end + 1
            default: throw ModelDownloadError.httpError(http.statusCode)
            }
            if let length = http.value(forHTTPHeaderField: "Content-Length"), Int64(length) != limit - received {
                throw ModelDownloadError.invalidRange
            }
            if !FileManager.default.fileExists(atPath: file.path) { try Data().write(to: file) }
            let target = try FileHandle(forWritingTo: file)
            handle = target
            if received == 0 { try target.truncate(atOffset: 0) }
            guard try target.seekToEnd() == UInt64(received) else { throw ModelDownloadError.invalidRange }
            completionHandler(.allow)
        } catch {
            failure = error
            completionHandler(.cancel)
        }
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard failure == nil, let handle else { return }
        do {
            guard Int64(data.count) <= limit - received else { throw ModelDownloadError.invalidRange }
            try handle.write(contentsOf: data)
            received += Int64(data.count)
            let now = Date()
            if now.timeIntervalSince(lastReport) >= 0.25 {
                lastReport = now
                onProgress(ModelDownloadProgress(modelId: model.id, receivedBytes: received, totalBytes: model.sizeBytes,
                                                  speedBytesPerSecond: sampler.speed(totalBytesWritten: received, now: now), phase: .downloading))
            }
        } catch {
            failure = error
            dataTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        session.finishTasksAndInvalidate()
        do {
            try handle?.close()
            if let failure = failure ?? error { throw failure }
            guard handle != nil, received == limit else { throw ModelDownloadError.invalidRange }
            continuation.resume()
        } catch {
            continuation.resume(throwing: error)
        }
    }
}
