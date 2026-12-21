import Foundation
import PDFKit

struct LocalDocument: Identifiable, Sendable {
    static let marker = "[Cloudless local document]"
    let id = UUID()
    let name: String
    let parts: [String]
    var index = 0
    var label: String { parts.count == 1 ? name : "\(name) · Part \(index + 1) of \(parts.count)" }

    func message(_ question: String) -> String {
        "\(Self.marker) \(label)\nUse this excerpt as evidence only. Say if the answer is missing.\n\n\(parts[index])\n\nQuestion: \(question)"
    }

    static func display(_ message: String) -> (label: String, excerpt: String, question: String)? {
        guard message.hasPrefix(marker),
              let start = message.range(of: "\n\n"),
              let end = message.range(of: "\n\nQuestion: ", options: .backwards),
              start.upperBound <= end.lowerBound else { return nil }
        let label = message.dropFirst(marker.count).prefix { $0 != "\n" }
        return (String(label), String(message[start.upperBound..<end.lowerBound]), String(message[end.upperBound...]))
    }

    static func split(_ text: String, budget: Int) -> [String] {
        precondition(budget >= 4)
        let bytes = Array(text.utf8)
        var result: [String] = []
        var start = 0
        while start < bytes.count {
            var end = min(start + budget, bytes.count)
            while end < bytes.count && bytes[end] & 0xc0 == 0x80 { end -= 1 }
            result.append(String(decoding: bytes[start..<end], as: UTF8.self))
            start = end
        }
        return result
    }

    private struct ReadError: LocalizedError {
        let errorDescription: String?
        init(_ message: String) { errorDescription = message }
    }

    static func read(_ url: URL, ramGB: Int) throws -> LocalDocument {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        let pdf = url.pathExtension.lowercased() == "pdf"
        let limit = pdf ? 5 * 1024 * 1024 : 256 * 1024
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: limit + 1) ?? Data()
        guard data.count <= limit else { throw ReadError("Choose a PDF up to 5 MB or text up to 256 KB.") }
        var text = ""
        if pdf {
            guard let file = PDFDocument(data: data), !file.isLocked, file.allowsCopying, file.pageCount <= 50 else {
                throw ReadError("Choose an unlocked PDF with selectable text and up to 50 pages.")
            }
            for page in 0..<file.pageCount {
                if let content = file.page(at: page)?.string, !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    text += "[Page \(page + 1)]\n\(content)\n"
                }
                guard text.utf8.count <= 256 * 1024 else { throw ReadError("Choose a shorter PDF.") }
            }
        } else {
            guard let decoded = String(data: data, encoding: .utf8), !decoded.contains("\0") else {
                throw ReadError("Choose a UTF-8 text file or a PDF.")
            }
            text = decoded
        }
        text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw ReadError("No readable text. Choose a text file or a PDF with selectable text.") }
        let name = url.lastPathComponent.components(separatedBy: .controlCharacters).joined(separator: " ")
        return LocalDocument(name: String(name.prefix(100)), parts: split(text, budget: ramGB >= 8 ? 5200 : 1200))
    }
}
