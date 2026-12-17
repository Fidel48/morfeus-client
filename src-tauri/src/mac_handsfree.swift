import AVFoundation
import Foundation

// Full-Duplex Hardware AEC Voice Engine for Morfeus (macOS)
// Uses Apple AVAudioEngine + VoiceProcessingIO (kAudioUnitSubType_VoiceProcessingIO)
// so TTS playback and microphone capture share the exact same hardware echo-cancellation graph.
// Communicates via newline-delimited JSON on stdin/stdout.

let stdoutLock = NSLock()

func emitJSON(_ dict: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let str = String(data: data, encoding: .utf8) else { return }
    stdoutLock.lock()
    FileHandle.standardOutput.write(Data((str + "\n").utf8))
    stdoutLock.unlock()
}

final class HandsFreeAecEngine {
    private let engine = AVAudioEngine()
    private let player = AVAudioPlayerNode()
    private let timePitch = AVAudioUnitTimePitch()
    private let captureNode = AVAudioMixerNode()
    private let muteNode = AVAudioMixerNode()

    private let playbackFormat = AVAudioFormat(standardFormatWithSampleRate: 24000, channels: 1)!
    private let captureFormat = AVAudioFormat(standardFormatWithSampleRate: 48000, channels: 1)!

    private let stateLock = NSLock()
    private var running = false
    private var aecEnabled = false

    // Adaptive VAD state (calibrated for Apple VoiceProcessingIO AEC output)
    private var sensitivity: Float = 1.0 // 0.72 high, 1.0 normal, 1.45 low
    private var noiseFloorRms: Float = 0.0012
    private var noiseFloorPeak: Float = 0.004
    private var echoFloorRms: Float = 0.0025
    private var echoFloorPeak: Float = 0.010

    // Capture & utterance state
    private let maxPrerollSamples = 48000 * 550 / 1000 // 550ms rolling pre-roll
    private let minOnsetSamples = 48000 * 45 / 1000    // 45ms onset
    private let minBargeInSamples = 48000 * 150 / 1000 // 150ms sustained human barge-in (ignores cold AEC transients)
    private var preroll: [Float] = []
    private var utterance: [Float] = []
    private var capturing = false
    private var wasBargeIn = false
    private var onsetFrames = 0
    private var bargeInFrames = 0
    private var utteranceStartedAt: Date?
    private var lastVoiceAt: Date?
    private var streamOpenedAt = Date()

    // Playback state
    private var isPlayingAudio = false
    private var hasConvergedAec = false
    private var playStartedAt: Date?
    private var echoCooldownUntil: Date?
    private var currentPlayId: Int = 0
    private var ttsHold = false

    // Telemetry state
    private var lastLevelEmit = Date.distantPast
    private var lastPhase = "listening"

    func start() throws {
        engine.attach(player)
        engine.attach(timePitch)
        engine.attach(captureNode)
        engine.attach(muteNode)

        let mixer = engine.mainMixerNode
        engine.connect(player, to: timePitch, format: playbackFormat)
        engine.connect(timePitch, to: mixer, format: playbackFormat)

        do {
            try engine.inputNode.setVoiceProcessingEnabled(true)
            aecEnabled = engine.inputNode.isVoiceProcessingEnabled
        } catch {
            aecEnabled = false
            emitJSON(["event": "warn", "message": "VoiceProcessingIO unavailable, falling back: \(error.localizedDescription)"])
        }

        // Route inputNode -> captureNode (vol 1.0, tapped) -> muteNode (vol 0.0) -> mainMixerNode
        // Keeps the VoiceProcessingIO input graph active with hardware AEC & zero mic-to-speaker feedback!
        captureNode.outputVolume = 1.0
        muteNode.outputVolume = 0.0
        engine.connect(engine.inputNode, to: captureNode, format: captureFormat)
        engine.connect(captureNode, to: muteNode, format: captureFormat)
        engine.connect(muteNode, to: mixer, format: captureFormat)

        captureNode.installTap(onBus: 0, bufferSize: 1024, format: captureFormat) { [weak self] buf, _ in
            self?.handleMicBuffer(buf)
        }

        engine.prepare()
        try engine.start()

        stateLock.lock()
        running = true
        streamOpenedAt = Date()
        preroll.reserveCapacity(maxPrerollSamples + 4096)
        stateLock.unlock()

        emitJSON(["event": "ready", "aec": aecEnabled])
        emitJSON(["event": "state", "phase": "listening"])

        // Start silence-detection monitor thread
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.monitorLoop()
        }
    }

    func stop() {
        stateLock.lock()
        running = false
        let pendingId = currentPlayId
        let wasPlaying = isPlayingAudio
        isPlayingAudio = false
        currentPlayId = 0
        stateLock.unlock()

        player.stop()
        if wasPlaying && pendingId > 0 {
            emitJSON(["event": "play_done", "id": pendingId, "interrupted": true])
        }
        captureNode.removeTap(onBus: 0)
        engine.stop()
    }

    func setSensitivity(_ name: String) {
        let val: Float
        switch name.lowercased() {
        case "high": val = 0.72
        case "low": val = 1.45
        default: val = 1.0
        }
        stateLock.lock()
        sensitivity = val
        stateLock.unlock()
    }

    func setTtsHold(_ hold: Bool) {
        stateLock.lock()
        ttsHold = hold
        stateLock.unlock()
    }

    func stopPlayback() {
        stateLock.lock()
        let prevId = currentPlayId
        let wasPlaying = isPlayingAudio
        isPlayingAudio = false
        currentPlayId = 0
        stateLock.unlock()

        player.stop()
        if wasPlaying && prevId > 0 {
            emitJSON(["event": "play_done", "id": prevId, "interrupted": true])
        }
    }

    func playWav(id: Int, path: String, speed: Float) {
        stateLock.lock()
        if ttsHold || capturing {
            stateLock.unlock()
            emitJSON(["event": "play_done", "id": id, "interrupted": true, "held": true])
            return
        }
        stateLock.unlock()

        let url = URL(fileURLWithPath: path)
        guard let audioFile = try? AVAudioFile(forReading: url) else {
            emitJSON(["event": "play_done", "id": id, "interrupted": false, "error": "Could not open wav"])
            return
        }

        // Convert WAV to player's fixed 24kHz mono Float32 format
        let srcFormat = audioFile.processingFormat
        let srcFrames = AVAudioFrameCount(audioFile.length)
        guard srcFrames > 0, let srcBuf = AVAudioPCMBuffer(pcmFormat: srcFormat, frameCapacity: srcFrames) else {
            emitJSON(["event": "play_done", "id": id, "interrupted": false])
            return
        }
        do {
            try audioFile.read(into: srcBuf)
        } catch {
            emitJSON(["event": "play_done", "id": id, "interrupted": false, "error": error.localizedDescription])
            return
        }

        let playBuf: AVAudioPCMBuffer
        if srcFormat.sampleRate == playbackFormat.sampleRate && srcFormat.channelCount == playbackFormat.channelCount && srcFormat.commonFormat == playbackFormat.commonFormat {
            playBuf = srcBuf
        } else if let converter = AVAudioConverter(from: srcFormat, to: playbackFormat) {
            let ratio = playbackFormat.sampleRate / srcFormat.sampleRate
            let dstCap = AVAudioFrameCount(Double(srcBuf.frameLength) * ratio) + 64
            guard let dstBuf = AVAudioPCMBuffer(pcmFormat: playbackFormat, frameCapacity: dstCap) else {
                emitJSON(["event": "play_done", "id": id, "interrupted": false])
                return
            }
            var inputProvided = false
            var convErr: NSError?
            converter.convert(to: dstBuf, error: &convErr) { _, outStatus in
                if inputProvided {
                    outStatus.pointee = .endOfStream
                    return nil
                }
                inputProvided = true
                outStatus.pointee = .haveData
                return srcBuf
            }
            if convErr != nil || dstBuf.frameLength == 0 {
                emitJSON(["event": "play_done", "id": id, "interrupted": false])
                return
            }
            playBuf = dstBuf
        } else {
            emitJSON(["event": "play_done", "id": id, "interrupted": false])
            return
        }

        let clampedRate = min(max(speed, 0.5), 2.0)
        timePitch.rate = clampedRate

        stateLock.lock()
        if ttsHold || capturing {
            stateLock.unlock()
            emitJSON(["event": "play_done", "id": id, "interrupted": true, "held": true])
            return
        }
        isPlayingAudio = true
        currentPlayId = id
        playStartedAt = Date()
        bargeInFrames = 0
        onsetFrames = 0
        echoFloorRms = max(noiseFloorRms * 1.5, 0.0020)
        echoFloorPeak = max(noiseFloorPeak * 1.6, 0.0070)
        preroll.removeAll(keepingCapacity: true)
        stateLock.unlock()

        if !engine.isRunning {
            try? engine.start()
        }

        player.stop()
        player.scheduleBuffer(playBuf, at: nil, options: []) { [weak self] in
            // Allow ~220ms for the hardware output pipeline to finish physically playing the final frames
            DispatchQueue.global(qos: .userInitiated).asyncAfter(deadline: .now() + 0.22) { [weak self] in
                guard let self = self else { return }
                self.stateLock.lock()
                let matches = (self.currentPlayId == id)
                let wasInterrupted = !matches || !self.isPlayingAudio
                if matches {
                    self.isPlayingAudio = false
                    self.currentPlayId = 0
                    if !self.capturing {
                        // 350ms room-reverb cooldown after audio finishes playing out of speakers
                        self.echoCooldownUntil = Date().addingTimeInterval(0.35)
                        self.onsetFrames = 0
                        self.bargeInFrames = 0
                        self.preroll.removeAll(keepingCapacity: true)
                    }
                }
                self.stateLock.unlock()

                if matches {
                    emitJSON(["event": "play_done", "id": id, "interrupted": wasInterrupted])
                }
            }
        }
        player.play()
    }

    private func handleMicBuffer(_ buf: AVAudioPCMBuffer) {
        guard let ch = buf.floatChannelData?[0] else { return }
        let n = Int(buf.frameLength)
        if n == 0 { return }

        var sumSq: Float = 0
        var peak: Float = 0
        var frameSamples = [Float](repeating: 0, count: n)
        for i in 0..<n {
            let s = ch[i]
            frameSamples[i] = s
            let a = abs(s)
            if a > peak { peak = a }
            sumSq += a * a
        }
        let rms = sqrt(sumSq / Float(n))

        var triggeredBargeIn = false
        var bargeRms: Float = 0
        var bargePeak: Float = 0
        var newPhaseToEmit: String?
        var levelToEmit: (Float, String)?

        stateLock.lock()
        guard running else {
            stateLock.unlock()
            return
        }

        let now = Date()

        // Maintain rolling pre-roll when not capturing
        if !capturing {
            preroll.append(contentsOf: frameSamples)
            if preroll.count > maxPrerollSamples {
                preroll.removeFirst(preroll.count - maxPrerollSamples)
            }
        }

        let warmedUp = now.timeIntervalSince(streamOpenedAt) >= 0.15

        if warmedUp {
            if capturing {
                utterance.append(contentsOf: frameSamples)
                let sustainRms = max(0.0045, noiseFloorRms * 2.0) * sensitivity
                let sustainPeak = max(0.012, noiseFloorPeak * 1.8) * sensitivity
                if rms > sustainRms || peak > sustainPeak {
                    lastVoiceAt = now
                }
            } else if isPlayingAudio {
                // AI is speaking through our hardware AEC AVAudioEngine!
                // Cold-start VoiceProcessingIO AEC needs ~550ms on the very first playback to
                // learn the room's acoustic impulse response; subsequent sentences settle in 220ms.
                let settleSec: TimeInterval = hasConvergedAec ? 0.22 : 0.55
                let settleDone = playStartedAt.map { now.timeIntervalSince($0) >= settleSec } ?? true
                if !settleDone {
                    updateEchoFloor(rms: rms, peak: peak)
                } else {
                    hasConvergedAec = true
                    let bargeRmsThresh = min(max(echoFloorRms * 3.5, noiseFloorRms * 5.0, 0.032), 0.14) * sensitivity
                    let bargePeakThresh = min(max(echoFloorPeak * 2.5, 0.075), 0.35) * sensitivity
                    let isBarge = (rms > bargeRmsThresh && peak > bargePeakThresh) || rms > (bargeRmsThresh * 1.45)
                    if isBarge {
                        bargeInFrames += n
                        if bargeInFrames >= minBargeInSamples {
                            bargeInFrames = 0
                            onsetFrames = 0
                            capturing = true
                            wasBargeIn = true
                            utteranceStartedAt = now
                            lastVoiceAt = now
                            ttsHold = true

                            // Preserve last ~400ms of pre-roll so the first word isn't clipped
                            let keep = 48000 * 400 / 1000
                            utterance.removeAll(keepingCapacity: true)
                            if preroll.count > keep {
                                utterance.append(contentsOf: preroll.suffix(keep))
                            } else {
                                utterance.append(contentsOf: preroll)
                            }
                            utterance.append(contentsOf: frameSamples)
                            preroll.removeAll(keepingCapacity: true)

                            let prevPlayId = currentPlayId
                            isPlayingAudio = false
                            currentPlayId = 0
                            triggeredBargeIn = true
                            bargeRms = rms
                            bargePeak = peak
                            lastPhase = "barge_in"
                            newPhaseToEmit = "barge_in"

                            // Stop player outside lock right below
                            if prevPlayId > 0 {
                                DispatchQueue.global(qos: .userInteractive).async {
                                    emitJSON(["event": "play_done", "id": prevPlayId, "interrupted": true])
                                }
                            }
                        }
                    } else {
                        bargeInFrames = max(0, bargeInFrames - n / 2)
                        updateEchoFloor(rms: rms, peak: peak)
                    }
                }
            } else {
                // Idle / listening for user speech
                let inCooldown = echoCooldownUntil.map { now < $0 } ?? false
                if inCooldown {
                    preroll.removeAll(keepingCapacity: true)
                    onsetFrames = 0
                } else {
                    let onsetRms = max(0.0075, noiseFloorRms * 3.0) * sensitivity
                    let onsetPeak = max(0.018, noiseFloorPeak * 2.5) * sensitivity
                    let strongPeak = max(0.035, noiseFloorPeak * 4.0) * sensitivity
                    let isVoice = (rms > onsetRms && peak > onsetPeak) || peak > strongPeak
                    if isVoice {
                        onsetFrames += n
                        if onsetFrames >= minOnsetSamples {
                            onsetFrames = 0
                            capturing = true
                            wasBargeIn = false
                            utteranceStartedAt = now
                            lastVoiceAt = now

                            utterance.removeAll(keepingCapacity: true)
                            utterance.append(contentsOf: preroll)
                            utterance.append(contentsOf: frameSamples)
                            preroll.removeAll(keepingCapacity: true)

                            lastPhase = "user_speaking"
                            newPhaseToEmit = "user_speaking"
                        }
                    } else {
                        onsetFrames = max(0, onsetFrames - n / 2)
                        updateNoiseFloor(rms: rms, peak: peak)
                    }
                }
            }
        }

        // Emit level telemetry at ~15 Hz
        if now.timeIntervalSince(lastLevelEmit) >= 0.066 {
            lastLevelEmit = now
            let phase: String
            if capturing {
                phase = wasBargeIn ? "barge_in" : "user_speaking"
            } else if isPlayingAudio {
                phase = "ai_speaking"
            } else {
                phase = "listening"
            }
            if phase != lastPhase {
                lastPhase = phase
                newPhaseToEmit = phase
            }
            let norm = min(max((rms - noiseFloorRms * 0.7) / 0.08, 0.0), 1.0)
            levelToEmit = (norm, phase)
        }

        stateLock.unlock()

        if triggeredBargeIn {
            // Instant non-blocking playback cut (never call player.stop() synchronously on the CoreAudio tap thread!)
            DispatchQueue.global(qos: .userInteractive).async { [weak self] in
                self?.player.stop()
            }
            emitJSON(["event": "barge_in", "rms": bargeRms, "peak": bargePeak])
        }
        if let ph = newPhaseToEmit {
            emitJSON(["event": "state", "phase": ph])
        }
        if let (lvl, ph) = levelToEmit {
            emitJSON(["event": "level", "level": lvl, "phase": ph])
        }
    }

    private func updateNoiseFloor(rms: Float, peak: Float) {
        let cRms = min(max(rms, 0.0003), 0.015)
        let cPeak = min(max(peak, 0.001), 0.035)
        let alpha: Float = cRms < noiseFloorRms ? 0.08 : 0.025
        noiseFloorRms = noiseFloorRms * (1.0 - alpha) + cRms * alpha
        noiseFloorPeak = noiseFloorPeak * (1.0 - alpha) + cPeak * alpha
    }

    private func updateEchoFloor(rms: Float, peak: Float) {
        let cRms = min(max(rms, 0.0005), 0.040)
        let cPeak = min(max(peak, 0.002), 0.100)
        let alpha: Float = 0.08
        echoFloorRms = echoFloorRms * (1.0 - alpha) + cRms * alpha
        echoFloorPeak = echoFloorPeak * (1.0 - alpha) + cPeak * alpha
    }

    private func monitorLoop() {
        while true {
            Thread.sleep(forTimeInterval: 0.045)

            var finishedJob: ([Float], Bool)?
            stateLock.lock()
            let stillRunning = running
            if stillRunning && capturing {
                let now = Date()
                let silenceSec: TimeInterval = wasBargeIn ? 0.90 : 0.95
                let silenceReached = lastVoiceAt.map { now.timeIntervalSince($0) >= silenceSec } ?? false
                let maxReached = utteranceStartedAt.map { now.timeIntervalSince($0) >= 25.0 } ?? false
                if silenceReached || maxReached {
                    finishedJob = (utterance, wasBargeIn)
                    utterance = []
                    capturing = false
                    wasBargeIn = false
                    utteranceStartedAt = nil
                    lastVoiceAt = nil
                    onsetFrames = 0
                    bargeInFrames = 0
                    lastPhase = "transcribing"
                }
            }
            stateLock.unlock()

            if !stillRunning { break }

            if let (samples, barge) = finishedJob {
                emitJSON(["event": "state", "phase": "transcribing"])
                if let wavPath = writeNormalizedWav(samples: samples, sampleRate: 48000) {
                    emitJSON(["event": "utterance", "wav_path": wavPath, "was_barge_in": barge])
                } else {
                    emitJSON(["event": "utterance", "wav_path": "", "was_barge_in": barge])
                }
            }
        }
    }

    private func writeNormalizedWav(samples: [Float], sampleRate: Int) -> String? {
        // Ignore clips shorter than 180ms
        if samples.count < (sampleRate * 180 / 1000) { return nil }

        var maxPeak: Float = 0
        for s in samples {
            let a = abs(s)
            if a > maxPeak { maxPeak = a }
        }
        if maxPeak < 0.005 { return nil }

        let gain = min(max(0.85 / maxPeak, 1.0), 10.0)
        let tempPath = NSTemporaryDirectory() + "morfeus_aec_\(UUID().uuidString).wav"
        let url = URL(fileURLWithPath: tempPath)

        guard let outFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: Double(sampleRate), channels: 1, interleaved: true),
              let file = try? AVAudioFile(forWriting: url, settings: outFormat.settings, commonFormat: .pcmFormatInt16, interleaved: true),
              let pcmBuf = AVAudioPCMBuffer(pcmFormat: outFormat, frameCapacity: AVAudioFrameCount(samples.count)) else {
            return nil
        }

        pcmBuf.frameLength = AVAudioFrameCount(samples.count)
        if let dst = pcmBuf.int16ChannelData?[0] {
            for i in 0..<samples.count {
                let v = min(max(samples[i] * gain, -1.0), 1.0)
                dst[i] = Int16(v * Float(Int16.max))
            }
        }

        do {
            try file.write(from: pcmBuf)
            return tempPath
        } catch {
            try? FileManager.default.removeItem(at: url)
            return nil
        }
    }
}

// ─── Main Entrypoint ──────────────────────────────────────────────────────────
let aecEngine = HandsFreeAecEngine()
do {
    try aecEngine.start()
} catch {
    emitJSON(["event": "error", "message": "Failed to start AVAudioEngine AEC: \(error.localizedDescription)"])
    exit(1)
}

// Read newline-delimited JSON commands from stdin
while let line = readLine() {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { continue }
    guard let data = trimmed.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let cmd = obj["cmd"] as? String else { continue }

    switch cmd {
    case "play":
        let id = obj["id"] as? Int ?? 0
        let path = obj["path"] as? String ?? ""
        let speed = (obj["speed"] as? NSNumber)?.floatValue ?? 1.0
        aecEngine.playWav(id: id, path: path, speed: speed)
    case "stop_play":
        aecEngine.stopPlayback()
    case "sensitivity":
        if let val = obj["value"] as? String {
            aecEngine.setSensitivity(val)
        }
    case "set_tts_hold":
        if let hold = obj["hold"] as? Bool {
            aecEngine.setTtsHold(hold)
        }
    case "quit":
        aecEngine.stop()
        exit(0)
    default:
        break
    }
}

aecEngine.stop()
exit(0)
