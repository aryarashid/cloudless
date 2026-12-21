import AVFoundation
import Speech
import SwiftUI

@MainActor
@Observable
final class LocalSpeech: NSObject, AVSpeechSynthesizerDelegate {
    private let reader = AVSpeechSynthesizer()
    private var utterance: AVSpeechUtterance?
    private var recognizer: SFSpeechRecognizer?
    private var task: SFSpeechRecognitionTask?
    private var audio: AVAudioEngine?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var session = UUID()
    private(set) var listening = false
    private(set) var readingID: UUID?
    private(set) var transcript = ""

    func stop() {
        session = UUID()
        if let audio {
            audio.stop()
            audio.inputNode.removeTap(onBus: 0)
            self.audio = nil
            let shared = AVAudioSession.sharedInstance()
            try? shared.setActive(false, options: .notifyOthersOnDeactivation)
            try? shared.setCategory(.soloAmbient, mode: .default)
        }
        request?.endAudio()
        request = nil
        task?.cancel()
        task = nil
        recognizer = nil
        listening = false
        transcript = ""
        if readingID != nil { reader.stopSpeaking(at: .immediate) }
        utterance = nil
        readingID = nil
    }

    func read(_ message: ChatMessage) {
        let cancel = readingID == message.id
        stop()
        guard !cancel else { return }
        reader.delegate = self
        let speech = AVSpeechUtterance(string: message.content)
        utterance = speech
        readingID = message.id
        reader.speak(speech)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        let id = ObjectIdentifier(utterance)
        Task { @MainActor in
            guard let current = self.utterance, ObjectIdentifier(current) == id else { return }
            self.utterance = nil
            self.readingID = nil
        }
    }

    func dictate(into vm: CloudlessViewModel) {
        stop()
        let token = session
        guard let recognizer = SFSpeechRecognizer(), recognizer.supportsOnDeviceRecognition else {
            vm.activeGenerationError = "On-device dictation is unavailable for this language. Check your keyboard and dictation settings."
            return
        }
        listening = true
        vm.activeGenerationError = nil
        Task { [self, vm] in
            let status = await withCheckedContinuation { completion in
                SFSpeechRecognizer.requestAuthorization { completion.resume(returning: $0) }
            }
            guard token == session else { return }
            guard status == .authorized else {
                stop()
                vm.activeGenerationError = "Allow Speech Recognition in Settings to dictate."
                return
            }
            let allowed = await AVAudioApplication.requestRecordPermission()
            guard token == session else { return }
            guard allowed else {
                stop()
                vm.activeGenerationError = "Allow Speech Recognition and Microphone in Settings to dictate."
                return
            }
            do {
                let shared = AVAudioSession.sharedInstance()
                try shared.setCategory(.record, mode: .measurement)
                try shared.setActive(true)
                let engine = AVAudioEngine()
                let input = engine.inputNode
                let format = input.outputFormat(forBus: 0)
                guard format.sampleRate > 0, format.channelCount > 0 else { throw CocoaError(.featureUnsupported) }
                let request = SFSpeechAudioBufferRecognitionRequest()
                request.requiresOnDeviceRecognition = true
                request.shouldReportPartialResults = true
                self.request = request
                self.recognizer = recognizer
                input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in request.append(buffer) }
                self.audio = engine
                try engine.start()
                task = recognizer.recognitionTask(with: request) { [weak self, weak vm] result, error in
                    let text = result?.bestTranscription.formattedString
                    let final = result?.isFinal == true
                    Task { @MainActor in
                        guard let self, token == self.session, let vm else { return }
                        if let text { self.transcript = text }
                        if final && !self.transcript.isEmpty { self.finish(into: vm) }
                        else if error != nil || final {
                            self.stop()
                            vm.activeGenerationError = "On-device dictation stopped. Check your offline language and try again."
                        }
                    }
                }
            } catch {
                stop()
                try? AVAudioSession.sharedInstance().setActive(false)
                try? AVAudioSession.sharedInstance().setCategory(.soloAmbient, mode: .default)
                vm.activeGenerationError = "Cannot start the microphone. Try again."
            }
        }
    }

    func finish(into vm: CloudlessViewModel) {
        vm.composerText = [vm.composerText, transcript].filter { !$0.isEmpty }.joined(separator: " ")
        stop()
    }
}
