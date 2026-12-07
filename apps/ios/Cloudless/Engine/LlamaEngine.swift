import Foundation
#if !targetEnvironment(simulator) && canImport(llama)
import llama
#endif

public struct InferenceTurn: Sendable {
    public let role: String
    public let content: String
}

/// Room kept free in the context for the reply when older turns are trimmed.
private let replyTokenReserve = 1024

/// Drops the oldest turns until the history fits about 3 UTF-8 bytes per token, keeping the
/// system prompt and the latest question. Without this, a long chat was cut at the token level,
/// which removed the system prompt and chat-template header and left about 256 tokens for the reply.
func clipInferenceTurns(_ turns: [InferenceTurn], contextTokens: Int) -> [InferenceTurn] {
    // Three UTF-8 bytes per token. Counting bytes keeps Chinese, Japanese and Korean text, which
    // takes about a token per character, inside the window. Plain English counts the same as before.
    let byteBudget = max(0, contextTokens - replyTokenReserve) * 3
    let lastUserIndex = turns.lastIndex { $0.role == "user" }
    var byteCount = turns.reduce(0) { $0 + $1.content.utf8.count }
    var kept: [InferenceTurn] = []
    for (index, turn) in turns.enumerated() {
        if byteCount > byteBudget && turn.role != "system" && index != lastUserIndex {
            byteCount -= turn.content.utf8.count
        } else {
            kept.append(turn)
        }
    }
    return alternateInferenceTurns(kept)
}

/// Chat templates such as Gemma's reject a history that opens with a reply or repeats a role.
/// Trimming can leave a reply first, and a reply stopped before its first word is removed,
/// leaving two questions together. Drop a leading reply and join neighbours from the same side.
func alternateInferenceTurns(_ turns: [InferenceTurn]) -> [InferenceTurn] {
    var result: [InferenceTurn] = []
    for turn in turns {
        let last = result.last
        if turn.role == "assistant" && (last == nil || last?.role == "system") { continue }
        if let last, last.role == turn.role, turn.role != "system" {
            result[result.count - 1] = InferenceTurn(role: last.role, content: last.content + "\n\n" + turn.content)
        } else {
            result.append(turn)
        }
    }
    return result
}

/// The context size a model gets on this phone: 4096 tokens with 8 GB of memory or more, else 2048.
public func phoneContextTokens(for model: MobileModelDefinition, ramGB: Int) -> Int {
    min(model.contextLength, ramGB >= 8 ? 4096 : 2048)
}

/// What to add after the chat template's reply header to turn thinking on or off.
/// llama.cpp's built-in templates have no thinking switch, so a Qwen reply header was left bare and
/// the model thought at length every time, sometimes until the reply ran out of room. Qwen 3.5's own
/// template ends the header with "<think>\n\n</think>\n\n" for thinking off and "<think>\n" for on.
/// Other families are left as they are.
func thinkingPrefill(prompt: String, template: String?, enableThinking: Bool) -> String {
    guard let template, template.contains("<think>"), prompt.hasSuffix("<|im_start|>assistant\n") else { return "" }
    return enableThinking ? "<think>\n" : "<think>\n\n</think>\n\n"
}

public struct InferenceChunk: Sendable {
    public let textDelta: String
    public let reasoningDelta: String
    public let tokensPerSecond: Double?
}

public enum InferenceError: LocalizedError {
    case simulatorRequiresDevice
    case failedToLoadModel(String)
    case failedToCreateContext
    case tokenizationFailed
    case decodeFailed

    public var errorDescription: String? {
        switch self {
        case .simulatorRequiresDevice:
            return "On-device Metal inference runs on physical iPhone and iPad hardware via Apple Metal (llama.cpp b12973)."
        case .failedToLoadModel(let name):
            return "Could not load \(name) into memory. Try a smaller model or close background apps."
        case .failedToCreateContext:
            return "Could not allocate local model context."
        case .tokenizationFailed:
            return "Could not tokenize prompt for the selected model."
        case .decodeFailed:
            return "Local inference stopped unexpectedly while decoding."
        }
    }
}

/// Real on-device GGUF inference engine powered by pinned ggml-org/llama.cpp b12973 with Metal GPU offload.
public actor LlamaEngine {
    #if !targetEnvironment(simulator) && canImport(llama)
    private var model: OpaquePointer?
    private var context: OpaquePointer?
    private var loadedModelID: String?
    private var backendInitialized = false
    #endif

    public init() {}

    public func unload() {
        #if !targetEnvironment(simulator) && canImport(llama)
        if let ctx = context {
            llama_free(ctx)
            context = nil
        }
        if let mdl = model {
            llama_model_free(mdl)
            model = nil
        }
        loadedModelID = nil
        #endif
    }

    public nonisolated func streamCompletion(
        modelDef: MobileModelDefinition,
        modelFileURL: URL,
        turns: [InferenceTurn],
        systemPrompt: String,
        enableThinking: Bool,
        maxTokens: Int = 1024
    ) -> AsyncThrowingStream<InferenceChunk, Error> {
        AsyncThrowingStream { continuation in
            let worker = Task {
                do {
                    try await self.runCompletion(
                        modelDef: modelDef,
                        modelFileURL: modelFileURL,
                        turns: turns,
                        systemPrompt: systemPrompt,
                        enableThinking: enableThinking,
                        maxTokens: maxTokens,
                        yield: { chunk in continuation.yield(chunk) }
                    )
                    continuation.finish()
                } catch {
                    continuation.finish(throwing: error)
                }
            }
            continuation.onTermination = { _ in
                worker.cancel()
            }
        }
    }

    private func runCompletion(
        modelDef: MobileModelDefinition,
        modelFileURL: URL,
        turns: [InferenceTurn],
        systemPrompt: String,
        enableThinking: Bool,
        maxTokens: Int,
        yield: @escaping @Sendable (InferenceChunk) -> Void
    ) async throws {
        #if targetEnvironment(simulator) || !canImport(llama)
        throw InferenceError.simulatorRequiresDevice
        #else
        if !backendInitialized {
            llama_backend_init()
            backendInitialized = true
        }

        if loadedModelID != modelDef.id || model == nil || context == nil {
            unload()
            var mParams = llama_model_default_params()
            mParams.n_gpu_layers = 99
            guard let loaded = llama_model_load_from_file(modelFileURL.path, mParams) else {
                throw InferenceError.failedToLoadModel(modelDef.displayName)
            }
            var cParams = llama_context_default_params()
            let ramGB = DeviceHardwareInfo.current().totalMemoryGB
            cParams.n_ctx = UInt32(phoneContextTokens(for: modelDef, ramGB: ramGB))
            cParams.n_batch = 512
            let threads = Int32(max(2, min(6, ProcessInfo.processInfo.activeProcessorCount - 1)))
            cParams.n_threads = threads
            cParams.n_threads_batch = threads
            guard let ctx = llama_init_from_model(loaded, cParams) else {
                llama_model_free(loaded)
                throw InferenceError.failedToCreateContext
            }
            self.model = loaded
            self.context = ctx
            self.loadedModelID = modelDef.id
        }

        guard let model, let context, let vocab = llama_model_get_vocab(model) else {
            throw InferenceError.failedToCreateContext
        }

        llama_memory_clear(llama_get_memory(context), true)

        var requestTurns: [InferenceTurn] = []
        if !systemPrompt.isEmpty {
            requestTurns.append(InferenceTurn(role: "system", content: systemPrompt))
        }
        requestTurns.append(contentsOf: turns)
        let clippedTurns = clipInferenceTurns(requestTurns, contextTokens: Int(llama_n_ctx(context)))
        let templated = formatChatPrompt(model: model, turns: clippedTurns)
        let template = llama_model_chat_template(model, nil).map { String(cString: $0) }
        let prefill = thinkingPrefill(prompt: templated, template: template, enableThinking: enableThinking)
        let prompt = templated + prefill
        let promptTokens = tokenize(vocab: vocab, text: prompt, addSpecial: true)
        guard !promptTokens.isEmpty else { throw InferenceError.tokenizationFailed }

        let maxCtx = Int(llama_n_ctx(context))
        let clippedPrompt = promptTokens.count > maxCtx - 256
            ? Array(promptTokens.suffix(max(64, maxCtx - 256)))
            : promptTokens

        // Prefill prompt in chunks of 512.
        let batchSize = 512
        var batch = llama_batch_init(Int32(batchSize), 0, 1)
        defer { llama_batch_free(batch) }

        var pos: Int32 = 0
        var idx = 0
        while idx < clippedPrompt.count {
            try Task.checkCancellation()
            let end = min(idx + batchSize, clippedPrompt.count)
            batch.n_tokens = 0
            for j in idx..<end {
                let slot = Int(batch.n_tokens)
                batch.token[slot] = clippedPrompt[j]
                batch.pos[slot] = pos
                batch.n_seq_id[slot] = 1
                batch.seq_id[slot]![0] = 0
                batch.logits[slot] = (j == clippedPrompt.count - 1) ? 1 : 0
                batch.n_tokens += 1
                pos += 1
            }
            if llama_decode(context, batch) != 0 {
                throw InferenceError.decodeFailed
            }
            idx = end
        }

        let chainParams = llama_sampler_chain_default_params()
        guard let sampler = llama_sampler_chain_init(chainParams) else {
            throw InferenceError.decodeFailed
        }
        defer { llama_sampler_free(sampler) }
        llama_sampler_chain_add(sampler, llama_sampler_init_top_k(40))
        llama_sampler_chain_add(sampler, llama_sampler_init_top_p(0.95, 1))
        llama_sampler_chain_add(sampler, llama_sampler_init_temp(0.65))
        llama_sampler_chain_add(sampler, llama_sampler_init_dist(UInt32.random(in: 1...UInt32.max)))

        // The opening think tag was written into the prompt, so pass it on for ThinkParser to see.
        if prefill.hasPrefix("<think>") && enableThinking {
            yield(InferenceChunk(textDelta: prefill, reasoningDelta: "", tokensPerSecond: nil))
        }

        var utf8Buffer = Data()
        let startTime = Date()
        var sampledTokens = 0
        let remainingCtx = max(0, maxCtx - Int(pos) - 2)
        let budget = min(maxTokens, remainingCtx)

        while sampledTokens < budget {
            if Task.isCancelled { break }
            let token = llama_sampler_sample(sampler, context, batch.n_tokens - 1)
            if llama_vocab_is_eog(vocab, token) { break }
            sampledTokens += 1

            if let pieceBytes = tokenToBytes(vocab: vocab, token: token) {
                utf8Buffer.append(pieceBytes)
                let decoded = Self.drainValidUTF8(&utf8Buffer)
                if !decoded.isEmpty {
                    let elapsed = max(0.05, Date().timeIntervalSince(startTime))
                    yield(InferenceChunk(
                        textDelta: decoded,
                        reasoningDelta: "",
                        tokensPerSecond: Double(sampledTokens) / elapsed
                    ))
                }
            }

            if sampledTokens >= budget { break }

            batch.n_tokens = 1
            batch.token[0] = token
            batch.pos[0] = pos
            batch.n_seq_id[0] = 1
            batch.seq_id[0]![0] = 0
            batch.logits[0] = 1
            pos += 1

            if llama_decode(context, batch) != 0 {
                throw InferenceError.decodeFailed
            }
        }

        if !utf8Buffer.isEmpty && !Task.isCancelled {
            let tail = String(decoding: utf8Buffer, as: UTF8.self)
            let elapsed = max(0.05, Date().timeIntervalSince(startTime))
            yield(InferenceChunk(textDelta: tail, reasoningDelta: "", tokensPerSecond: Double(sampledTokens) / elapsed))
        }
        #endif
    }

    /// Drains all complete leading UTF-8 code points from `buffer`, retaining at most
    /// an incomplete trailing multibyte sequence (up to 3 bytes).
    static func drainValidUTF8(_ buffer: inout Data) -> String {
        if buffer.isEmpty { return "" }
        if let valid = String(data: buffer, encoding: .utf8) {
            buffer.removeAll(keepingCapacity: true)
            return valid
        }
        // Check if trimming 1..3 trailing bytes yields a valid UTF-8 prefix.
        let maxTrim = min(3, buffer.count - 1)
        if maxTrim >= 1 {
            for trim in 1...maxTrim {
                let prefix = buffer.prefix(buffer.count - trim)
                if let valid = String(data: prefix, encoding: .utf8) {
                    buffer = Data(buffer.suffix(trim))
                    return valid
                }
            }
        }
        // If buffer has grown past 4 bytes without valid UTF-8, flush with lossy decoding so we never stall.
        if buffer.count >= 4 {
            let lossy = String(decoding: buffer, as: UTF8.self)
            buffer.removeAll(keepingCapacity: true)
            return lossy
        }
        return ""
    }

    #if !targetEnvironment(simulator) && canImport(llama)
    private func formatChatPrompt(model: OpaquePointer, turns allTurns: [InferenceTurn]) -> String {

        if let tmpl = llama_model_chat_template(model, nil) {
            let roleCStrs = allTurns.map { strdup($0.role) }
            let contentCStrs = allTurns.map { strdup($0.content) }
            defer {
                roleCStrs.forEach { free($0) }
                contentCStrs.forEach { free($0) }
            }
            var cMsgs = zip(roleCStrs, contentCStrs).map {
                llama_chat_message(role: $0, content: $1)
            }
            let needed = cMsgs.withUnsafeBufferPointer { buf -> Int32 in
                llama_chat_apply_template(tmpl, buf.baseAddress, buf.count, true, nil, 0)
            }
            if needed > 0 {
                var out = [CChar](repeating: 0, count: Int(needed) + 1)
                let written = cMsgs.withUnsafeBufferPointer { buf -> Int32 in
                    llama_chat_apply_template(tmpl, buf.baseAddress, buf.count, true, &out, Int32(out.count))
                }
                if written > 0 {
                    return String(cString: out)
                }
            }
        }

        var fallback = ""
        for t in allTurns {
            fallback += "<|im_start|>\(t.role)\n\(t.content)<|im_end|>\n"
        }
        fallback += "<|im_start|>assistant\n"
        return fallback
    }

    private func tokenize(vocab: OpaquePointer, text: String, addSpecial: Bool) -> [llama_token] {
        let utf8Count = text.utf8.count
        let maxCount = max(utf8Count + 16, 32)
        var tokens = [llama_token](repeating: 0, count: maxCount)
        let n = text.withCString { cStr in
            llama_tokenize(vocab, cStr, Int32(utf8Count), &tokens, Int32(maxCount), addSpecial, true)
        }
        if n < 0 {
            let needed = Int(-n)
            var resized = [llama_token](repeating: 0, count: needed)
            let n2 = text.withCString { cStr in
                llama_tokenize(vocab, cStr, Int32(utf8Count), &resized, Int32(needed), addSpecial, true)
            }
            return n2 > 0 ? Array(resized.prefix(Int(n2))) : []
        }
        return Array(tokens.prefix(Int(n)))
    }

    private func tokenToBytes(vocab: OpaquePointer, token: llama_token) -> Data? {
        var buf = [CChar](repeating: 0, count: 64)
        let n = llama_token_to_piece(vocab, token, &buf, Int32(buf.count), 0, true)
        if n > 0 {
            return Data(bytes: buf, count: Int(n))
        }
        if n < 0 {
            let needed = Int(-n)
            var bigger = [CChar](repeating: 0, count: needed)
            let n2 = llama_token_to_piece(vocab, token, &bigger, Int32(needed), 0, true)
            if n2 > 0 {
                return Data(bytes: bigger, count: Int(n2))
            }
        }
        return nil
    }
    #endif
}
