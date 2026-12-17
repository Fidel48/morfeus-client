//! Native Full-Duplex Hands-Free Voice Engine with macOS Hardware Acoustic Echo Cancellation (AEC)
//!
//! On macOS, launches the embedded `mac_handsfree` Swift binary powered by Apple's
//! `AVAudioEngine` + `VoiceProcessingIO` (`setVoiceProcessingEnabled(true)`).
//! Routing BOTH microphone capture AND TTS WAV playback (`kokoro_speak_native`) through
//! the same `AVAudioEngine` gives Apple's hardware AEC DSP a sample-accurate playback
//! reference signal (~35 dB echo cancellation on MacBook built-in speakers), so Morfeus
//! completely ignores his own voice while letting the human interrupt naturally anytime.

use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use tauri::{AppHandle, Emitter};

#[cfg(target_os = "macos")]
use std::collections::HashMap;
#[cfg(target_os = "macos")]
use std::io::{BufRead, BufReader, Write};
#[cfg(target_os = "macos")]
use std::process::{ChildStdin, Command, Stdio};
#[cfg(target_os = "macos")]
use std::sync::{Arc, Mutex, OnceLock};

use super::voice::{AI_AUDIO_PLAYING, HANDSFREE_TTS_HOLD, IS_AI_SPEAKING, IS_CONTINUOUS_MODE, SPEECH_GENERATION};

static HANDSFREE_ACTIVE: AtomicBool = AtomicBool::new(false);
static HANDSFREE_SESSION_ID: AtomicU64 = AtomicU64::new(0);
static HANDSFREE_SENSITIVITY_MILLI: AtomicU32 = AtomicU32::new(1000);

#[cfg(target_os = "macos")]
static NEXT_PLAY_ID: AtomicU64 = AtomicU64::new(1);

#[cfg(target_os = "macos")]
extern "C" {
    fn check_and_request_mic_permission() -> i32;
}

#[cfg(target_os = "macos")]
const MAC_HANDSFREE_EMBEDDED: &[u8] = include_bytes!(env!("MAC_HANDSFREE_BIN"));

#[cfg(target_os = "macos")]
fn resolve_mac_handsfree_bin() -> Result<std::path::PathBuf, String> {
    let compiled_path = std::path::Path::new(env!("MAC_HANDSFREE_BIN"));
    if compiled_path.exists() {
        return Ok(compiled_path.to_path_buf());
    }

    let target_path = std::env::temp_dir().join("morfeus_mac_handsfree_bin");
    let needs_extract = match std::fs::metadata(&target_path) {
        Ok(meta) => meta.len() != MAC_HANDSFREE_EMBEDDED.len() as u64,
        Err(_) => true,
    };

    if needs_extract {
        use std::os::unix::fs::PermissionsExt;
        let stage_path = std::env::temp_dir().join(format!(
            "morfeus_mac_handsfree_stage_{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::write(&stage_path, MAC_HANDSFREE_EMBEDDED)
            .map_err(|e| format!("Failed to extract mac_handsfree binary: {}", e))?;
        let perms = std::fs::Permissions::from_mode(0o755);
        std::fs::set_permissions(&stage_path, perms)
            .map_err(|e| format!("Failed to set permissions on mac_handsfree binary: {}", e))?;
        let _ = std::fs::remove_file(&target_path);
        std::fs::rename(&stage_path, &target_path)
            .map_err(|e| format!("Failed to finalize mac_handsfree binary: {}", e))?;
    }

    Ok(target_path)
}

#[cfg(target_os = "macos")]
#[derive(Debug)]
struct PlayDoneResult {
    interrupted: bool,
    held: bool,
}

#[cfg(target_os = "macos")]
struct AecDaemonHandle {
    session_id: u64,
    stdin: Arc<Mutex<ChildStdin>>,
    pid: u32,
    pending_plays: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<PlayDoneResult>>>>,
}

#[cfg(target_os = "macos")]
static AEC_DAEMON: OnceLock<Mutex<Option<AecDaemonHandle>>> = OnceLock::new();

#[cfg(target_os = "macos")]
fn daemon_slot() -> &'static Mutex<Option<AecDaemonHandle>> {
    AEC_DAEMON.get_or_init(|| Mutex::new(None))
}

#[cfg(target_os = "macos")]
fn send_daemon_json(payload: serde_json::Value) -> bool {
    let stdin_arc = {
        let guard = match daemon_slot().lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        guard.as_ref().map(|h| Arc::clone(&h.stdin))
    };
    let Some(stdin_arc) = stdin_arc else {
        return false;
    };
    let line = format!("{}\n", payload);
    let ok = if let Ok(mut stdin) = stdin_arc.lock() {
        stdin.write_all(line.as_bytes()).is_ok() && stdin.flush().is_ok()
    } else {
        false
    };
    ok
}

/// If the macOS hardware AEC Hands-Free daemon is active, route WAV playback through
/// its `AVAudioEngine` so hardware echo cancellation subtracts Morfeus's voice cleanly.
/// Returns `None` if Hands-Free is inactive (caller falls back to `afplay`).
#[cfg(target_os = "macos")]
pub async fn play_wav_via_aec_if_active(
    path: &std::path::Path,
    speed: f64,
) -> Option<Result<(), String>> {
    if !HANDSFREE_ACTIVE.load(Ordering::SeqCst) {
        return None;
    }

    let (stdin_arc, pending_plays) = {
        let guard = daemon_slot().lock().ok()?;
        let handle = guard.as_ref()?;
        (Arc::clone(&handle.stdin), Arc::clone(&handle.pending_plays))
    };

    if HANDSFREE_TTS_HOLD.load(Ordering::SeqCst) {
        return Some(Err("tts-held: user is speaking".to_string()));
    }

    let play_id = NEXT_PLAY_ID.fetch_add(1, Ordering::SeqCst);
    let (tx, rx) = tokio::sync::oneshot::channel::<PlayDoneResult>();
    if let Ok(mut map) = pending_plays.lock() {
        map.insert(play_id, tx);
    }

    let cmd = serde_json::json!({
        "cmd": "play",
        "id": play_id,
        "path": path.to_string_lossy(),
        "speed": speed.clamp(0.5, 2.0),
    });
    let line = format!("{}\n", cmd);
    let write_ok = stdin_arc
        .lock()
        .map(|mut s| s.write_all(line.as_bytes()).is_ok() && s.flush().is_ok())
        .unwrap_or(false);

    if !write_ok {
        if let Ok(mut map) = pending_plays.lock() {
            map.remove(&play_id);
        }
        return None;
    }

    IS_AI_SPEAKING.store(true, Ordering::SeqCst);
    AI_AUDIO_PLAYING.store(true, Ordering::SeqCst);

    let outcome = tokio::time::timeout(std::time::Duration::from_secs(45), rx).await;

    AI_AUDIO_PLAYING.store(false, Ordering::SeqCst);
    IS_AI_SPEAKING.store(false, Ordering::SeqCst);

    match outcome {
        Ok(Ok(res)) => {
            if res.held || (res.interrupted && HANDSFREE_TTS_HOLD.load(Ordering::SeqCst)) {
                Some(Err("tts-held: interrupted by user".to_string()))
            } else if res.interrupted {
                Some(Err("tts-cancelled: playback stopped".to_string()))
            } else {
                Some(Ok(()))
            }
        }
        _ => {
            if let Ok(mut map) = pending_plays.lock() {
                map.remove(&play_id);
            }
            if HANDSFREE_TTS_HOLD.load(Ordering::SeqCst) {
                Some(Err("tts-held: interrupted by user".to_string()))
            } else {
                Some(Err("tts-cancelled: playback ended".to_string()))
            }
        }
    }
}

#[cfg(target_os = "macos")]
pub fn stop_aec_playback_if_active() {
    if HANDSFREE_ACTIVE.load(Ordering::SeqCst) {
        let _ = send_daemon_json(serde_json::json!({ "cmd": "stop_play" }));
    }
}

/// Core adaptive VAD & barge-in decision model (unit-tested).
#[derive(Debug, Clone)]
pub struct AdaptiveVad {
    pub noise_floor_rms: f32,
    pub noise_floor_peak: f32,
    pub echo_floor_rms: f32,
    pub echo_floor_peak: f32,
    pub sensitivity: f32, // 0.72 (high) .. 1.0 (normal) .. 1.45 (low)
}

impl Default for AdaptiveVad {
    fn default() -> Self {
        Self {
            noise_floor_rms: 0.0012,
            noise_floor_peak: 0.004,
            echo_floor_rms: 0.0025,
            echo_floor_peak: 0.010,
            sensitivity: 1.0,
        }
    }
}

impl AdaptiveVad {
    pub fn update_noise_floor(&mut self, rms: f32, peak: f32) {
        let clamped_rms = rms.clamp(0.0003, 0.015);
        let clamped_peak = peak.clamp(0.001, 0.035);
        let alpha = if clamped_rms < self.noise_floor_rms { 0.08 } else { 0.025 };
        self.noise_floor_rms = self.noise_floor_rms * (1.0 - alpha) + clamped_rms * alpha;
        self.noise_floor_peak = self.noise_floor_peak * (1.0 - alpha) + clamped_peak * alpha;
    }

    pub fn reset_echo_floor(&mut self) {
        self.echo_floor_rms = (self.noise_floor_rms * 1.5).max(0.0020);
        self.echo_floor_peak = (self.noise_floor_peak * 1.6).max(0.0070);
    }

    pub fn update_echo_floor(&mut self, rms: f32, peak: f32) {
        let clamped_rms = rms.clamp(0.0005, 0.040);
        let clamped_peak = peak.clamp(0.002, 0.100);
        let alpha = 0.08;
        self.echo_floor_rms = self.echo_floor_rms * (1.0 - alpha) + clamped_rms * alpha;
        self.echo_floor_peak = self.echo_floor_peak * (1.0 - alpha) + clamped_peak * alpha;
    }

    pub fn is_voice_onset(&self, rms: f32, peak: f32) -> bool {
        let rms_thresh = (self.noise_floor_rms * 3.0).max(0.0075) * self.sensitivity;
        let peak_thresh = (self.noise_floor_peak * 2.5).max(0.018) * self.sensitivity;
        let strong_peak = (self.noise_floor_peak * 4.0).max(0.035) * self.sensitivity;
        (rms > rms_thresh && peak > peak_thresh) || peak > strong_peak
    }

    pub fn is_voice_sustain(&self, rms: f32, peak: f32) -> bool {
        let rms_thresh = (self.noise_floor_rms * 2.0).max(0.0045) * self.sensitivity;
        let peak_thresh = (self.noise_floor_peak * 1.8).max(0.012) * self.sensitivity;
        rms > rms_thresh || peak > peak_thresh
    }

    pub fn is_barge_in_frame(&self, rms: f32, peak: f32) -> bool {
        let rms_thresh = (self.echo_floor_rms * 3.5)
            .max(self.noise_floor_rms * 5.0)
            .max(0.032)
            .min(0.14)
            * self.sensitivity;
        let peak_thresh = (self.echo_floor_peak * 2.5)
            .max(0.075)
            .min(0.35)
            * self.sensitivity;
        (rms > rms_thresh && peak > peak_thresh) || rms > (rms_thresh * 1.45)
    }
}

fn parse_sensitivity_milli(sensitivity: &str) -> u32 {
    match sensitivity.trim().to_lowercase().as_str() {
        "high" => 720,
        "low" => 1450,
        _ => 1000,
    }
}

#[derive(Clone, serde::Serialize)]
struct HandsFreeStatePayload {
    phase: String,
}

#[derive(Clone, serde::Serialize)]
struct HandsFreeLevelPayload {
    level: f32,
    phase: String,
}

#[derive(Clone, serde::Serialize)]
struct HandsFreeTranscriptPayload {
    text: String,
    was_barge_in: bool,
}

#[derive(Clone, serde::Serialize)]
struct HandsFreeBargeInPayload {
    rms: f32,
    peak: f32,
}

#[tauri::command]
pub fn set_handsfree_tts_hold(hold: bool) -> Result<(), String> {
    HANDSFREE_TTS_HOLD.store(hold, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    {
        let _ = send_daemon_json(serde_json::json!({ "cmd": "set_tts_hold", "hold": hold }));
    }
    Ok(())
}

#[tauri::command]
pub fn set_handsfree_sensitivity(sensitivity: String) -> Result<(), String> {
    HANDSFREE_SENSITIVITY_MILLI.store(parse_sensitivity_milli(&sensitivity), Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    {
        let _ = send_daemon_json(serde_json::json!({ "cmd": "sensitivity", "value": sensitivity }));
    }
    Ok(())
}

#[tauri::command]
pub fn is_handsfree_active() -> bool {
    HANDSFREE_ACTIVE.load(Ordering::SeqCst)
}

#[cfg(target_os = "macos")]
fn shutdown_existing_daemon() {
    let old = daemon_slot().lock().ok().and_then(|mut g| g.take());
    if let Some(handle) = old {
        if let Ok(mut stdin) = handle.stdin.lock() {
            let _ = stdin.write_all(b"{\"cmd\":\"quit\"}\n");
            let _ = stdin.flush();
        }
        if let Ok(mut map) = handle.pending_plays.lock() {
            for (_, tx) in map.drain() {
                let _ = tx.send(PlayDoneResult {
                    interrupted: true,
                    held: false,
                });
            }
        }
        let pid = handle.pid;
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(150));
            let _ = Command::new("kill").args(["-TERM", &pid.to_string()]).output();
        });
    }
}

#[tauri::command]
pub async fn stop_handsfree_session(app: AppHandle) -> Result<(), String> {
    // Bump SPEECH_GENERATION immediately so any in-flight Phonon/Kokoro HTTP synthesis
    // is discarded instead of falling through to `afplay` after Hands-Free stops.
    SPEECH_GENERATION.fetch_add(1, Ordering::SeqCst);
    HANDSFREE_SESSION_ID.fetch_add(1, Ordering::SeqCst);
    HANDSFREE_ACTIVE.store(false, Ordering::SeqCst);
    HANDSFREE_TTS_HOLD.store(false, Ordering::SeqCst);
    IS_CONTINUOUS_MODE.store(false, Ordering::SeqCst);
    IS_AI_SPEAKING.store(false, Ordering::SeqCst);
    AI_AUDIO_PLAYING.store(false, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    {
        shutdown_existing_daemon();
        let _ = tokio::process::Command::new("killall").arg("afplay").output().await;
        let _ = tokio::process::Command::new("killall").arg("say").output().await;
    }
    let _ = app.emit(
        "handsfree-state",
        HandsFreeStatePayload {
            phase: "stopped".to_string(),
        },
    );
    Ok(())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub async fn start_handsfree_session(
    app: AppHandle,
    sensitivity: Option<String>,
) -> Result<(), String> {
    if let Some(s) = sensitivity {
        HANDSFREE_SENSITIVITY_MILLI.store(parse_sensitivity_milli(&s), Ordering::SeqCst);
    }
    HANDSFREE_ACTIVE.store(true, Ordering::SeqCst);
    IS_CONTINUOUS_MODE.store(true, Ordering::SeqCst);
    HANDSFREE_TTS_HOLD.store(false, Ordering::SeqCst);
    let _ = app.emit(
        "handsfree-state",
        HandsFreeStatePayload {
            phase: "listening".to_string(),
        },
    );
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub async fn start_handsfree_session(
    app: AppHandle,
    sensitivity: Option<String>,
) -> Result<(), String> {
    // 1. Check macOS TCC microphone permission via Objective-C bridge
    let mic_status = unsafe { check_and_request_mic_permission() };
    if mic_status == 2 {
        return Err(
            "Microphone permission denied. Please allow microphone access in macOS System Settings → Privacy & Security → Microphone."
                .to_string(),
        );
    }

    let sens_label = sensitivity.unwrap_or_else(|| "normal".to_string());
    HANDSFREE_SENSITIVITY_MILLI.store(parse_sensitivity_milli(&sens_label), Ordering::SeqCst);

    shutdown_existing_daemon();

    let bin_path = resolve_mac_handsfree_bin()?;
    let mut child = Command::new(&bin_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Failed to start hardware AEC voice engine: {}", e))?;

    let pid = child.id();
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "Failed to open stdin for mac_handsfree".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "Failed to open stdout for mac_handsfree".to_string())?;

    let session_id = HANDSFREE_SESSION_ID.fetch_add(1, Ordering::SeqCst) + 1;
    let pending_plays: Arc<Mutex<HashMap<u64, tokio::sync::oneshot::Sender<PlayDoneResult>>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let stdin_arc = Arc::new(Mutex::new(stdin));

    {
        let mut slot = daemon_slot().lock().map_err(|e| e.to_string())?;
        *slot = Some(AecDaemonHandle {
            session_id,
            stdin: Arc::clone(&stdin_arc),
            pid,
            pending_plays: Arc::clone(&pending_plays),
        });
    }

    HANDSFREE_ACTIVE.store(true, Ordering::SeqCst);
    IS_CONTINUOUS_MODE.store(true, Ordering::SeqCst);
    HANDSFREE_TTS_HOLD.store(false, Ordering::SeqCst);

    // Send initial sensitivity
    let _ = send_daemon_json(serde_json::json!({ "cmd": "sensitivity", "value": sens_label }));

    let _ = crate::logger::log_to_file(
        &app,
        "info",
        &format!("🎙️ Starting Hardware-AEC Hands-Free Voice session #{} (pid={})", session_id, pid),
    );

    let app_reader = app.clone();
    std::thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line_res in reader.lines() {
            if HANDSFREE_SESSION_ID.load(Ordering::SeqCst) != session_id {
                break;
            }
            let Ok(line) = line_res else { break };
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
                continue;
            };
            let ev = val.get("event").and_then(|v| v.as_str()).unwrap_or("");

            match ev {
                "ready" => {
                    let aec = val.get("aec").and_then(|v| v.as_bool()).unwrap_or(false);
                    let _ = crate::logger::log_to_file(
                        &app_reader,
                        "info",
                        &format!("✅ Hands-Free AudioEngine ready (hardware AEC={})", aec),
                    );
                }
                "warn" | "error" => {
                    let msg = val.get("message").and_then(|v| v.as_str()).unwrap_or("");
                    let _ = crate::logger::log_to_file(&app_reader, ev, &format!("Hands-Free: {}", msg));
                }
                "state" => {
                    let phase = val.get("phase").and_then(|v| v.as_str()).unwrap_or("listening");
                    let _ = app_reader.emit(
                        "handsfree-state",
                        HandsFreeStatePayload {
                            phase: phase.to_string(),
                        },
                    );
                }
                "level" => {
                    let level = val.get("level").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                    let phase = val.get("phase").and_then(|v| v.as_str()).unwrap_or("listening");
                    let _ = app_reader.emit(
                        "handsfree-level",
                        HandsFreeLevelPayload {
                            level,
                            phase: phase.to_string(),
                        },
                    );
                }
                "play_done" => {
                    let id = val.get("id").and_then(|v| v.as_u64()).unwrap_or(0);
                    let interrupted = val.get("interrupted").and_then(|v| v.as_bool()).unwrap_or(false);
                    let held = val.get("held").and_then(|v| v.as_bool()).unwrap_or(false);
                    if let Ok(mut map) = pending_plays.lock() {
                        if let Some(tx) = map.remove(&id) {
                            let _ = tx.send(PlayDoneResult { interrupted, held });
                        }
                    }
                }
                "barge_in" => {
                    let rms = val.get("rms").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                    let peak = val.get("peak").and_then(|v| v.as_f64()).unwrap_or(0.0) as f32;
                    HANDSFREE_TTS_HOLD.store(true, Ordering::SeqCst);
                    SPEECH_GENERATION.fetch_add(1, Ordering::SeqCst);
                    AI_AUDIO_PLAYING.store(false, Ordering::SeqCst);
                    IS_AI_SPEAKING.store(false, Ordering::SeqCst);
                    let _ = crate::logger::log_to_file(
                        &app_reader,
                        "info",
                        &format!("⚡ Hands-Free AEC Barge-In! (rms={:.4}, peak={:.4})", rms, peak),
                    );
                    let _ = app_reader.emit("handsfree-barge-in", HandsFreeBargeInPayload { rms, peak });
                }
                "utterance" => {
                    let wav_path = val.get("wav_path").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let was_barge_in = val.get("was_barge_in").and_then(|v| v.as_bool()).unwrap_or(false);
                    let app_tx = app_reader.clone();
                    std::thread::spawn(move || {
                        let transcript = if wav_path.is_empty() {
                            Ok(String::new())
                        } else {
                            transcribe_wav_file_mac(&app_tx, &wav_path)
                        };
                        if !wav_path.is_empty() {
                            let _ = std::fs::remove_file(&wav_path);
                        }

                        if !HANDSFREE_ACTIVE.load(Ordering::SeqCst)
                            || HANDSFREE_SESSION_ID.load(Ordering::SeqCst) != session_id
                        {
                            HANDSFREE_TTS_HOLD.store(false, Ordering::SeqCst);
                            return;
                        }

                        match transcript {
                            Ok(text) if !text.trim().is_empty() && text.trim().len() >= 2 => {
                                let clean = text.trim().to_string();
                                let _ = crate::logger::log_to_file(
                                    &app_tx,
                                    "info",
                                    &format!("🗣️ Hands-Free AEC transcript (barge_in={}): '{}'", was_barge_in, clean),
                                );
                                let _ = app_tx.emit(
                                    "handsfree-transcript",
                                    HandsFreeTranscriptPayload {
                                        text: clean,
                                        was_barge_in,
                                    },
                                );
                            }
                            _ => {
                                if was_barge_in {
                                    let _ = crate::logger::log_to_file(
                                        &app_tx,
                                        "info",
                                        "↩️ Hands-Free barge-in false alarm (no speech) -> resuming AI",
                                    );
                                    HANDSFREE_TTS_HOLD.store(false, Ordering::SeqCst);
                                    let _ = send_daemon_json(serde_json::json!({ "cmd": "set_tts_hold", "hold": false }));
                                    let _ = app_tx.emit("handsfree-barge-in-cancelled", ());
                                }
                                let _ = app_tx.emit(
                                    "handsfree-state",
                                    HandsFreeStatePayload {
                                        phase: "listening".to_string(),
                                    },
                                );
                            }
                        }
                    });
                }
                _ => {}
            }
        }

        let _ = child.wait();
        if let Ok(mut map) = pending_plays.lock() {
            for (_, tx) in map.drain() {
                let _ = tx.send(PlayDoneResult {
                    interrupted: true,
                    held: false,
                });
            }
        }
        if let Ok(mut slot) = daemon_slot().lock() {
            if slot.as_ref().map(|h| h.session_id) == Some(session_id) {
                *slot = None;
            }
        }
        let _ = crate::logger::log_to_file(
            &app_reader,
            "info",
            &format!("🛑 Hands-Free AEC session #{} stopped", session_id),
        );
    });

    Ok(())
}

#[cfg(target_os = "macos")]
fn transcribe_wav_file_mac(app: &AppHandle, wav_path: &str) -> Result<String, String> {
    let mac_speech_bin = super::voice::resolve_mac_speech_bin()?;
    let output = Command::new(&mac_speech_bin)
        .arg(wav_path)
        .output()
        .map_err(|e| format!("Failed to run Apple Speech recognizer: {}", e))?;

    let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !stderr.is_empty() {
        let _ = crate::logger::log_to_file(
            app,
            "warn",
            &format!("Hands-Free mac_speech stderr: {}", stderr),
        );
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_adaptive_vad_ignores_ambient_noise_and_detects_voice() {
        let mut vad = AdaptiveVad::default();
        for _ in 0..40 {
            vad.update_noise_floor(0.0010, 0.003);
            assert!(!vad.is_voice_onset(0.0010, 0.003));
        }
        assert!(vad.is_voice_onset(0.025, 0.065));
        assert!(vad.is_voice_sustain(0.012, 0.025));
    }

    #[test]
    fn test_adaptive_vad_barge_in_with_hardware_aec_levels() {
        let mut vad = AdaptiveVad::default();
        vad.reset_echo_floor();
        // Measured MacBook speaker playback after Apple VoiceProcessingIO AEC: ~0.0015 RMS / 0.007 Peak
        for _ in 0..40 {
            vad.update_echo_floor(0.0015, 0.007);
        }
        // Speaker playback bleed MUST NOT trigger self-barge-in
        assert!(!vad.is_barge_in_frame(0.007, 0.020));
        // Real human speaking over the AI (~0.045 RMS / 0.12 Peak) MUST trigger barge-in
        assert!(vad.is_barge_in_frame(0.045, 0.12));
    }

    #[test]
    fn test_sensitivity_multiplier() {
        let mut vad = AdaptiveVad::default();
        vad.echo_floor_rms = 0.002;
        vad.echo_floor_peak = 0.008;

        vad.sensitivity = parse_sensitivity_milli("high") as f32 / 1000.0;
        assert!(vad.is_barge_in_frame(0.026, 0.060));

        vad.sensitivity = parse_sensitivity_milli("low") as f32 / 1000.0;
        assert!(!vad.is_barge_in_frame(0.026, 0.060));
        assert!(vad.is_barge_in_frame(0.055, 0.12));
    }
}
