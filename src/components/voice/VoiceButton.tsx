import React, { useCallback, useRef, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Mic, MicOff, Square, AudioLines } from 'lucide-react';
import { listen } from '@tauri-apps/api/event';
import { cn } from '@/lib/utils';
import { useVoiceStore, HandsFreePhase } from '@/stores/voiceStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useChatStore } from '@/stores/chatStore';
import { tauriApi } from '@/lib/tauri';
import { interruptAiSpeech, speechQueue, isConversationalStopPhrase, isLikelySelfEcho } from '@/lib/kokoroTts';

interface VoiceButtonProps {
  currentInput?: string;
  onTranscript: (text: string) => void;
  onAutoSend?: (text?: string, options?: { forceInterrupt?: boolean }) => void;
  className?: string;
}

declare global {
  interface Window {
    SpeechRecognition: any;
    webkitSpeechRecognition: any;
  }
}

// ─── Platform detection ───────────────────────────────────────────────────────
const isMacOS = typeof navigator !== 'undefined' &&
  /Mac/i.test(navigator.platform || navigator.userAgent) &&
  !/iPhone|iPad/i.test(navigator.userAgent);

const getSupportedMimeType = () => {
  if (typeof MediaRecorder === 'undefined') return '';
  const types = ['audio/mp4', 'audio/m4a', 'audio/aac', 'audio/wav', 'audio/webm;codecs=opus', 'audio/webm'];
  for (const t of types) {
    if (MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
};

const getSpeechRecognition = () => {
  if (typeof window === 'undefined') return false;
  return window.SpeechRecognition || window.webkitSpeechRecognition;
};

export const VoiceButton: React.FC<VoiceButtonProps> = ({ currentInput = '', onTranscript, onAutoSend, className }) => {
  const {
    status,
    setStatus,
    micAvailable,
    setMicAvailable,
    waveformData,
    updateWaveform,
    isSpeaking,
    handsFreePhase,
    setHandsFreePhase,
    setMicLevel,
    setHandsFreeNotice,
  } = useVoiceStore();
  const { settings, updateSettings } = useSettingsStore();

  const isHandsFreeActive = Boolean(settings.continuous_voice);
  const isPttMode = settings.ptt_mode && !isHandsFreeActive;

  const isRecording = status === 'recording';
  const isTranscribing = status === 'transcribing';

  const isHandlingClick = useRef(false);
  const isStartingRef = useRef(false);
  const recognitionRef = useRef<any>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioChunksRef = useRef<Blob[]>([]);
  const silenceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const waveformIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const usingNativeRef = useRef(false);
  const currentInputRef = useRef(currentInput);
  // Guards against stopMacRecording running twice for one utterance (duplicate silence events,
  // leaked listeners, or manual stop racing the silence detector) which sends the text twice.
  const isStoppingRef = useRef(false);
  const lastTranscriptRef = useRef<{ text: string; at: number }>({ text: '', at: 0 });
  const liveWaveformRef = useRef<number[]>(new Array(20).fill(0));

  const showTransientNotice = useCallback(
    (msg: string, ms = 2500) => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      setHandsFreeNotice(msg);
      noticeTimerRef.current = setTimeout(() => {
        setHandsFreeNotice(null);
      }, ms);
    },
    [setHandsFreeNotice]
  );

  // Dispatch a finished transcript to chat exactly once (drops identical repeats within 1s).
  const dispatchTranscript = useCallback((text: string, forceInterrupt = false) => {
    const now = Date.now();
    const last = lastTranscriptRef.current;
    if (!forceInterrupt && text === last.text && now - last.at < 1000) {
      console.warn('[VoiceButton] Dropped duplicate transcript within 1s window.');
      return false;
    }
    lastTranscriptRef.current = { text, at: now };
    onAutoSendRef.current?.(text, forceInterrupt ? { forceInterrupt: true } : undefined);
    onTranscriptRef.current('');
    return true;
  }, []);

  const onTranscriptRef = useRef(onTranscript);
  const onAutoSendRef = useRef(onAutoSend);
  useEffect(() => { currentInputRef.current = currentInput; }, [currentInput]);
  useEffect(() => { onTranscriptRef.current = onTranscript; }, [onTranscript]);
  useEffect(() => { onAutoSendRef.current = onAutoSend; }, [onAutoSend]);

  useEffect(() => {
    setMicAvailable(true);
  }, [setMicAvailable]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
      if (waveformIntervalRef.current) clearInterval(waveformIntervalRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      if (recognitionRef.current) {
        try { recognitionRef.current.abort(); } catch {}
        recognitionRef.current = null;
      }
      if (isMacOS) {
        tauriApi.stopHandsfreeSession().catch(() => {});
      }
    };
  }, []);

  // ─── Waveform helpers (fallback synthetic waveform for one-shot/Windows) ──
  const startWaveform = useCallback(() => {
    if (waveformIntervalRef.current) clearInterval(waveformIntervalRef.current);
    waveformIntervalRef.current = setInterval(() => {
      updateWaveform(Array.from({ length: 20 }, () => Math.random()));
    }, 80);
  }, [updateWaveform]);

  const stopWaveform = useCallback(() => {
    if (waveformIntervalRef.current) clearInterval(waveformIntervalRef.current);
    waveformIntervalRef.current = null;
    liveWaveformRef.current = new Array(20).fill(0);
    updateWaveform(new Array(20).fill(0));
    setMicLevel(0);
  }, [updateWaveform, setMicLevel]);

  // ─── macOS Path (One-Shot / PTT): Native Rust CoreAudio + SFSpeechRecognizer ──
  const startMacRecording = useCallback(async () => {
    const isBusy = useChatStore.getState().isStreaming || useVoiceStore.getState().isSpeaking;
    const currentStatus = useVoiceStore.getState().status;
    if (isStartingRef.current || isStoppingRef.current || currentStatus === 'recording' || currentStatus === 'transcribing' || isBusy) return;
    isStartingRef.current = true;

    try {
      usingNativeRef.current = true;
      await tauriApi.startRecording();
      statusRef.current = 'recording';
      setStatus('recording');
      startWaveform();
    } catch (err: any) {
      console.error('[VoiceButton/Mac] Native recording start error:', err);
      tauriApi.appendSystemLog('error', `Mac recording start error: ${err?.message || err}`);
      stopWaveform();
      usingNativeRef.current = false;
      statusRef.current = 'idle';
      setStatus('idle');
    } finally {
      isStartingRef.current = false;
    }
  }, [setStatus, startWaveform, stopWaveform]);

  const stopMacRecording = useCallback(async () => {
    if (isStoppingRef.current) return;
    isStoppingRef.current = true;
    stopWaveform();
    statusRef.current = 'transcribing';
    setStatus('transcribing');

    try {
      const text = await Promise.race([
        tauriApi.stopAndTranscribe(),
        new Promise<string>((_, reject) =>
          setTimeout(() => reject(new Error('Transcription timed out after 10s')), 10000)
        )
      ]);
      const trimmed = text ? text.trim() : '';
      if (trimmed) {
        dispatchTranscript(trimmed, false);
      }
    } catch (err: any) {
      const errMsg = String(err?.message || err || '');
      const isNoSpeech = /no speech detected/i.test(errMsg);
      if (!isNoSpeech) {
        console.error('[VoiceButton/Mac] Native STT error:', err);
        tauriApi.appendSystemLog('error', `Mac STT error: ${errMsg}`);
      }
    } finally {
      statusRef.current = 'idle';
      setStatus('idle');
      usingNativeRef.current = false;
      isStoppingRef.current = false;
    }
  }, [dispatchTranscript, setStatus, stopWaveform]);

  // ─── Windows Path: Browser SpeechRecognition (Chromium / Edge) — PRESERVED ──
  const startBrowserRecording = useCallback(() => {
    const isBusy = useChatStore.getState().isStreaming || useVoiceStore.getState().isSpeaking;
    const SR = getSpeechRecognition();
    if (!SR || status !== 'idle' || (isBusy && !isHandsFreeActiveRef.current)) return;

    try {
      const rec = new SR();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';

      let latestText = '';
      let initialInput = '';
      let bargedIn = false;

      const resetSilenceTimer = () => {
        if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
        silenceTimerRef.current = setTimeout(() => {
          if (recognitionRef.current) recognitionRef.current.stop();
        }, 1600);
      };

      rec.onstart = () => {
        initialInput = currentInputRef.current.trim();
        setStatus('recording');
        if (isHandsFreeActiveRef.current) {
          setHandsFreePhase('listening');
        }
        resetSilenceTimer();
        startWaveform();
      };

      rec.onresult = (event: any) => {
        resetSilenceTimer();

        // Full-Duplex VAD Barge-in in Hands-Free Mode (Windows 11)
        if (isHandsFreeActiveRef.current && (useVoiceStore.getState().isSpeaking || useChatStore.getState().isStreaming)) {
          if (!bargedIn) {
            console.log('[VoiceButton/Browser] ⚡ Full-Duplex Hands-Free Barge-in triggered!');
            bargedIn = true;
            speechQueue.pause();
            setHandsFreePhase('barge_in');
          }
        } else if (isHandsFreeActiveRef.current) {
          setHandsFreePhase('user_speaking');
        }

        let finalTranscript = '';
        let interimTranscript = '';

        for (let i = 0; i < event.results.length; ++i) {
          const res = event.results[i];
          if (res.isFinal) {
            finalTranscript += (finalTranscript ? ' ' : '') + res[0].transcript.trim();
          } else {
            interimTranscript += (interimTranscript ? ' ' : '') + res[0].transcript.trim();
          }
        }

        const sessionText = (finalTranscript + (interimTranscript ? ' ' + interimTranscript : '')).trim();
        latestText = initialInput ? `${initialInput} ${sessionText}` : sessionText;
        onTranscriptRef.current(latestText);
      };

      rec.onerror = (event: any) => {
        console.error('[VoiceButton] SpeechRecognition error:', event.error);
        tauriApi.appendSystemLog('warn', `SpeechRecognition error: ${event.error}`);

        if (event.error === 'not-allowed') {
          stopWaveform();
          setStatus('idle');
          onTranscriptRef.current('⚠️ Microphone access denied. Please allow microphone access in your system settings.');
        }
      };

      rec.onend = () => {
        if (silenceTimerRef.current) clearTimeout(silenceTimerRef.current);
        stopWaveform();
        setStatus('idle');

        const textToSend = latestText.trim();
        if (textToSend) {
          if (bargedIn && isConversationalStopPhrase(textToSend)) {
            interruptAiSpeech(true);
            onTranscriptRef.current('');
            showTransientNotice("Stopped — I'm listening");
            setHandsFreePhase('listening');
          } else {
            if (bargedIn) {
              interruptAiSpeech(true);
            }
            dispatchTranscript(textToSend, bargedIn);
          }
        } else if (bargedIn) {
          speechQueue.resume();
        }

        if (isHandsFreeActiveRef.current) {
          setTimeout(() => {
            const isBusyNow = useChatStore.getState().isStreaming || useVoiceStore.getState().isSpeaking;
            if (isHandsFreeActiveRef.current && statusRef.current === 'idle' && !isBusyNow) {
              startRecordingRef.current();
            }
          }, 300);
        }
      };

      rec.start();
      recognitionRef.current = rec;
      usingNativeRef.current = false;
    } catch (e: any) {
      console.error('[VoiceButton] Failed to start SpeechRecognition:', e);
      tauriApi.appendSystemLog('error', `SpeechRecognition failed to launch: ${e?.message || e}`);
      stopWaveform();
      setStatus('idle');
    }
  }, [dispatchTranscript, setHandsFreePhase, setStatus, showTransientNotice, startWaveform, status, stopWaveform]);

  const stopBrowserRecording = useCallback(() => {
    if (status !== 'recording' || !recognitionRef.current) return;
    recognitionRef.current.stop();
  }, [status]);

  // ─── Fallback MediaRecorder ───────────────────────────────────────────────
  const startNativeRecording = useCallback(async () => {
    if (isStartingRef.current || status === 'recording' || status === 'transcribing') return;
    isStartingRef.current = true;

    try {
      usingNativeRef.current = true;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });

      const mimeType = getSupportedMimeType();
      const mediaRecorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      mediaRecorderRef.current = mediaRecorder;
      audioChunksRef.current = [];

      mediaRecorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          audioChunksRef.current.push(event.data);
        }
      };

      mediaRecorder.onstop = () => setStatus('idle');

      mediaRecorder.start(100);
      setStatus('recording');
      startWaveform();
    } catch (err: any) {
      console.error('[VoiceButton] Microphone access error:', err);
      tauriApi.appendSystemLog('error', `Microphone error: ${err?.message || err}`);
      stopWaveform();
      usingNativeRef.current = false;
      mediaRecorderRef.current = null;
      setStatus('idle');
    } finally {
      isStartingRef.current = false;
    }
  }, [status, setStatus, startWaveform, stopWaveform]);

  const stopNativeRecording = useCallback(async () => {
    stopWaveform();
    if (mediaRecorderRef.current && mediaRecorderRef.current.state === 'recording') {
      try {
        mediaRecorderRef.current.stop();
        mediaRecorderRef.current.stream.getTracks().forEach(t => t.stop());
      } catch (e) {
        console.error('[VoiceButton] Error stopping MediaRecorder:', e);
        setStatus('idle');
      }
    } else {
      setStatus('idle');
    }
    mediaRecorderRef.current = null;
    usingNativeRef.current = false;
  }, [setStatus, stopWaveform]);

  // ─── Unified start/stop dispatch (manual / Windows) ───────────────────────
  const startRecording = useCallback(() => {
    if (isMacOS) {
      startMacRecording();
    } else {
      const SR = getSpeechRecognition();
      if (SR) startBrowserRecording();
      else startNativeRecording();
    }
  }, [startMacRecording, startBrowserRecording, startNativeRecording]);

  const stopRecording = useCallback(() => {
    const currentStatus = useVoiceStore.getState().status;
    if (currentStatus !== 'recording' && statusRef.current !== 'recording') return;
    if (isMacOS) {
      stopMacRecording();
    } else if (usingNativeRef.current) {
      stopNativeRecording();
    } else {
      stopBrowserRecording();
    }
  }, [stopMacRecording, stopNativeRecording, stopBrowserRecording]);

  // ─── Refs for event listeners ─────────────────────────────────────────────
  const startRecordingRef = useRef(startRecording);
  const stopRecordingRef = useRef(stopRecording);
  const statusRef = useRef(status);
  const isHandsFreeActiveRef = useRef(isHandsFreeActive);

  useEffect(() => { startRecordingRef.current = startRecording; }, [startRecording]);
  useEffect(() => { stopRecordingRef.current = stopRecording; }, [stopRecording]);
  useEffect(() => { statusRef.current = status; }, [status]);
  useEffect(() => { isHandsFreeActiveRef.current = isHandsFreeActive; }, [isHandsFreeActive]);

  // ─── macOS Full-Duplex Hands-Free Native Session Lifecycle ────────────────
  useEffect(() => {
    if (!isMacOS) return;

    if (!isHandsFreeActive) {
      tauriApi.stopHandsfreeSession().catch(() => {});
      setHandsFreePhase('stopped');
      setHandsFreeNotice(null);
      if (statusRef.current === 'recording' && !usingNativeRef.current) {
        statusRef.current = 'idle';
        setStatus('idle');
      }
      stopWaveform();
      return;
    }

    let cancelled = false;
    const unlisteners: Array<() => void> = [];

    const setup = async () => {
      // If a legacy one-shot recording was open, stop it cleanly first
      if (usingNativeRef.current && statusRef.current === 'recording') {
        await tauriApi.stopRecording().catch(() => {});
        usingNativeRef.current = false;
      }

      const u1 = await listen<{ phase: HandsFreePhase }>('handsfree-state', (ev) => {
        if (cancelled || !isHandsFreeActiveRef.current) return;
        const phase = ev.payload?.phase || 'listening';
        setHandsFreePhase(phase);
        if (phase === 'transcribing') {
          statusRef.current = 'transcribing';
          setStatus('transcribing');
        } else if (phase === 'stopped') {
          statusRef.current = 'idle';
          setStatus('idle');
        } else {
          statusRef.current = 'recording';
          setStatus('recording');
        }
      });
      if (cancelled) { u1(); return; }
      unlisteners.push(u1);

      const u2 = await listen<{ level: number; phase: HandsFreePhase }>('handsfree-level', (ev) => {
        if (cancelled || !isHandsFreeActiveRef.current) return;
        const level = Math.max(0, Math.min(1, ev.payload?.level ?? 0));
        setMicLevel(level);
        const next = [...liveWaveformRef.current.slice(1), Math.max(0.08, level)];
        liveWaveformRef.current = next;
        updateWaveform(next);
      });
      if (cancelled) { u2(); return; }
      unlisteners.push(u2);

      const u3 = await listen<{ rms: number; peak: number }>('handsfree-barge-in', () => {
        if (cancelled || !isHandsFreeActiveRef.current) return;
        console.log('[HandsFree] ⚡ Human spoke over AI — pausing AI speech & listening!');
        // Pause speech queue immediately (Rust has already killed afplay/say in <20ms).
        // If transcription returns empty (cough/noise), handsfree-barge-in-cancelled will resume!
        speechQueue.pause();
        setHandsFreePhase('barge_in');
        showTransientNotice('Listening to you…', 4000);
      });
      if (cancelled) { u3(); return; }
      unlisteners.push(u3);

      const u4 = await listen('handsfree-barge-in-cancelled', () => {
        if (cancelled || !isHandsFreeActiveRef.current) return;
        console.log('[HandsFree] ↩️ False-alarm barge-in — resuming AI playback.');
        setHandsFreeNotice(null);
        speechQueue.resume();
      });
      if (cancelled) { u4(); return; }
      unlisteners.push(u4);

      const u5 = await listen<{ text: string; was_barge_in: boolean }>('handsfree-transcript', (ev) => {
        if (cancelled || !isHandsFreeActiveRef.current) return;
        const text = (ev.payload?.text || '').trim();
        const wasBargeIn = Boolean(ev.payload?.was_barge_in);
        if (!text) return;

        // 1. Conversational stop phrase while speaking over AI -> stop & keep listening!
        if (wasBargeIn && isConversationalStopPhrase(text)) {
          console.log('[HandsFree] 🛑 Conversational stop phrase:', text);
          interruptAiSpeech(true);
          tauriApi.setHandsfreeTtsHold(false).catch(() => {});
          showTransientNotice("Stopped — I'm listening", 2500);
          setHandsFreePhase('listening');
          return;
        }

        // 1b. Secondary echo guard: ignore short barge-in phrases that verbatim match AI's just-spoken words
        if (wasBargeIn && isLikelySelfEcho(text, speechQueue.getRecentlySpoken())) {
          console.log('[HandsFree] ↩️ Dropped residual self-echo barge-in:', text);
          tauriApi.setHandsfreeTtsHold(false).catch(() => {});
          setHandsFreeNotice(null);
          speechQueue.resume();
          return;
        }

        // 2. Real human speech (either fresh turn or substantive barge-in)
        const needsPreempt =
          wasBargeIn ||
          useVoiceStore.getState().isSpeaking ||
          useChatStore.getState().isStreaming ||
          speechQueue.isPaused();

        if (needsPreempt) {
          interruptAiSpeech(true);
        }
        tauriApi.setHandsfreeTtsHold(false).catch(() => {});
        setHandsFreeNotice(null);
        dispatchTranscript(text, needsPreempt);
      });
      if (cancelled) { u5(); return; }
      unlisteners.push(u5);

      try {
        await tauriApi.startHandsfreeSession('normal');
        if (!cancelled) {
          statusRef.current = 'recording';
          setStatus('recording');
          setHandsFreePhase('listening');
        }
      } catch (err: any) {
        console.error('[HandsFree] Failed to start session:', err);
        tauriApi.appendSystemLog('error', `Hands-Free start failed: ${err?.message || err}`);
        updateSettings({ continuous_voice: false });
        setHandsFreePhase('stopped');
        statusRef.current = 'idle';
        setStatus('idle');
        onTranscriptRef.current(`⚠️ ${err?.message || 'Could not start Hands-Free microphone.'}`);
      }
    };

    setup();

    return () => {
      cancelled = true;
      for (const u of unlisteners) {
        try { u(); } catch {}
      }
    };
  }, [
    isHandsFreeActive,
    dispatchTranscript,
    setHandsFreeNotice,
    setHandsFreePhase,
    setMicLevel,
    setStatus,
    showTransientNotice,
    stopWaveform,
    updateSettings,
    updateWaveform,
  ]);

  // ─── Listen for hardware silence detection (manual one-shot mode on macOS) ─
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    listen('voice-silence-detected', () => {
      // Only handle one-shot silence events when Hands-Free native loop is NOT active
      if (isMacOS && isHandsFreeActiveRef.current) return;
      if (statusRef.current === 'recording' && !isStoppingRef.current) {
        stopRecordingRef.current();
      }
    }).then((fn) => {
      if (cancelled) fn(); else unlisten = fn;
    }).catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, []);

  // ─── Keep Rust aware of Continuous / Hands-Free flag (non-macOS) ──────────
  useEffect(() => {
    if (!isMacOS) {
      tauriApi.setContinuousMode(isHandsFreeActive).catch(() => {});
    }
  }, [isHandsFreeActive]);

  // ─── Windows / Non-macOS Auto-Arm after AI finishes speaking ──────────────
  useEffect(() => {
    if (isMacOS) return;

    const handlePlaybackComplete = () => {
      if (isHandsFreeActiveRef.current) {
        tauriApi.setAiSpeaking(false).catch(() => {});
        useVoiceStore.getState().setIsSpeaking(false);
        setHandsFreePhase('listening');
        setTimeout(() => {
          const isBusy = useChatStore.getState().isStreaming || useVoiceStore.getState().isSpeaking;
          if (isHandsFreeActiveRef.current && statusRef.current === 'idle' && !isBusy) {
            startRecordingRef.current();
          }
        }, 300);
      }
    };

    window.addEventListener('speech-playback-complete', handlePlaybackComplete);
    return () => {
      window.removeEventListener('speech-playback-complete', handlePlaybackComplete);
    };
  }, [setHandsFreePhase]);

  // ─── Listen for `morfeus-end-call` tool event to cleanly terminate voice session ───
  useEffect(() => {
    const handleEndCall = () => {
      isHandsFreeActiveRef.current = false;
      tauriApi.setContinuousMode(false).catch(() => {});
      if (isMacOS) {
        tauriApi.stopHandsfreeSession().catch(() => {});
      }
      setHandsFreePhase('stopped');
      setHandsFreeNotice(null);
      if (statusRef.current === 'recording' && (!isMacOS || usingNativeRef.current)) {
        stopRecordingRef.current();
      } else {
        stopWaveform();
        statusRef.current = 'idle';
        setStatus('idle');
      }
    };
    window.addEventListener('morfeus-end-call', handleEndCall);
    return () => {
      window.removeEventListener('morfeus-end-call', handleEndCall);
    };
  }, [setHandsFreeNotice, setHandsFreePhase, setStatus, stopWaveform]);

  // ─── Non-macOS (Windows) Hands-Free Auto-Arm Watchdog ─────────────────────
  useEffect(() => {
    if (isMacOS || !isHandsFreeActive) return;

    const checkAndArm = () => {
      const speaking = useVoiceStore.getState().isSpeaking;
      const streaming = useChatStore.getState().isStreaming;
      const isBusy = speaking || streaming || isStartingRef.current;
      if (isHandsFreeActiveRef.current && statusRef.current === 'idle' && !isBusy) {
        startRecordingRef.current();
      }
    };

    checkAndArm();
    const interval = setInterval(checkAndArm, 800);
    return () => clearInterval(interval);
  }, [isHandsFreeActive]);

  // ─── If voice readout is turned off, disengage Hands-Free and stop mic ────
  useEffect(() => {
    if (!settings.tts_enabled && isHandsFreeActive) {
      updateSettings({ continuous_voice: false });
      tauriApi.setContinuousMode(false).catch(() => {});
      if (isMacOS) {
        tauriApi.stopHandsfreeSession().catch(() => {});
      } else if (statusRef.current === 'recording') {
        stopRecordingRef.current();
      }
      setHandsFreePhase('stopped');
    }
  }, [settings.tts_enabled, isHandsFreeActive, updateSettings, setHandsFreePhase]);

  // ─── Interaction Handlers ─────────────────────────────────────────────────

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!isPttMode) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);

    if (isHandlingClick.current) return;
    isHandlingClick.current = true;
    setTimeout(() => { isHandlingClick.current = false; }, 300);

    startRecording();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (!isPttMode) return;
    e.preventDefault();
    e.currentTarget.releasePointerCapture(e.pointerId);
    stopRecording();
  };

  const handleClick = (e: React.MouseEvent) => {
    if (isPttMode) return;
    e.preventDefault();

    if (isHandlingClick.current) return;
    isHandlingClick.current = true;
    setTimeout(() => { isHandlingClick.current = false; }, 300);

    // In Hands-Free mode on macOS: clicking the mic while AI speaks immediately interrupts AI,
    // or if idle/listening, stops Hands-Free cleanly.
    if (isHandsFreeActive && isMacOS) {
      if (useVoiceStore.getState().isSpeaking || useChatStore.getState().isStreaming) {
        interruptAiSpeech(true);
        showTransientNotice("Stopped — I'm listening", 2000);
        return;
      }
      interruptAiSpeech(true);
      updateSettings({ continuous_voice: false });
      return;
    }

    // If AI is currently speaking or streaming, clicking the voice button immediately silences it and begins listening
    if (useVoiceStore.getState().isSpeaking || useChatStore.getState().isStreaming) {
      interruptAiSpeech(true);
      setTimeout(() => {
        if (statusRef.current === 'idle') {
          startRecordingRef.current();
        }
      }, 150);
      return;
    }

    if (isRecording) {
      stopRecording();
    } else {
      startRecording();
    }
  };

  const handleToggleHandsFree = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const nextVal = !isHandsFreeActive;
    if (!nextVal) {
      // Turning off Hands-Free immediately silences any active Phonon/Kokoro speech & stream
      // so queued sentences never leak into afplay/say after the AEC daemon closes.
      interruptAiSpeech(true);
    }
    updateSettings({
      continuous_voice: nextVal,
      ...(nextVal ? { tts_enabled: true } : {}),
    });

    if (!isMacOS) {
      tauriApi.setContinuousMode(nextVal).catch(() => {});
      if (nextVal) {
        if (status === 'idle') {
          setTimeout(() => startRecording(), 100);
        }
      } else if (status === 'recording') {
        stopRecording();
      }
    }
  };

  if (!micAvailable) {
    return (
      <button
        disabled
        className={cn('p-2.5 rounded-xl text-zinc-600 cursor-not-allowed', className)}
        title="Microphone not available"
      >
        <MicOff size={18} />
      </button>
    );
  }

  const isUserActivelySpeaking =
    handsFreePhase === 'user_speaking' || handsFreePhase === 'barge_in';

  return (
    <div className={cn('relative flex items-center gap-1.5', className)}>
      <AnimatePresence>
        {isRecording && !isHandsFreeActive && (
          <motion.div
            initial={{ opacity: 0, width: 0 }}
            animate={{ opacity: 1, width: 'auto' }}
            exit={{ opacity: 0, width: 0 }}
            className="flex items-center gap-0.5 mr-1 overflow-hidden"
          >
            {waveformData.slice(0, 12).map((val, i) => (
              <motion.div
                key={i}
                animate={{ height: `${Math.max(4, val * 20)}px` }}
                transition={{ duration: 0.08 }}
                className="w-0.5 rounded-full bg-violet-400"
                style={{ minHeight: 4, maxHeight: 20 }}
              />
            ))}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main Mic Toggle Button */}
      <motion.button
        type="button"
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onClick={handleClick}
        whileTap={{ scale: 0.92 }}
        className={cn(
          'p-2 rounded-xl transition-all duration-150',
          isHandsFreeActive
            ? isUserActivelySpeaking
              ? 'bg-violet-500/25 text-violet-200 border border-violet-400/50 shadow-[0_0_14px_rgba(139,92,246,0.35)]'
              : isSpeaking
              ? 'bg-amber-500/20 text-amber-300 border border-amber-500/40 shadow-[0_0_12px_rgba(245,158,11,0.25)]'
              : isTranscribing
              ? 'bg-violet-500/20 text-violet-300 border border-violet-500/40 animate-pulse'
              : 'bg-emerald-500/15 text-emerald-300 hover:bg-emerald-500/25 border border-emerald-500/35 shadow-[0_0_10px_rgba(16,185,129,0.2)]'
            : isRecording
            ? 'bg-red-500/20 text-red-400 border border-red-500/40 shadow-[0_0_12px_rgba(239,68,68,0.3)] animate-pulse'
            : isTranscribing
            ? 'bg-violet-500/20 text-violet-400 border border-violet-500/40 animate-pulse-slow'
            : 'text-zinc-400 hover:text-white hover:bg-white/8 border border-transparent'
        )}
        title={
          isHandsFreeActive
            ? isSpeaking
              ? 'Hands-Free Voice Active: Speak anytime to interrupt Morfeus, or click to silence'
              : 'Hands-Free Voice Listening: Speak naturally, or click to stop Hands-Free'
            : isRecording
            ? (isPttMode ? 'Release to send' : 'Listening... Click to finish speaking & send')
            : isTranscribing
            ? 'Transcribing speech…'
            : (isPttMode ? 'Hold to record (PTT)' : 'Click to start recording')
        }
      >
        {isRecording && !isHandsFreeActive
          ? <Square size={17} className="fill-red-400" />
          : isHandsFreeActive && isSpeaking
          ? <Square size={17} className="fill-amber-300" />
          : isTranscribing
          ? <Mic size={17} className="animate-pulse text-violet-400" />
          : <Mic size={17} />
        }
      </motion.button>

      {/* Hands-Free Voice Toggle Pill */}
      <motion.button
        type="button"
        whileTap={{ scale: 0.94 }}
        onClick={handleToggleHandsFree}
        className={cn(
          'hidden sm:flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[11px] font-medium transition-all select-none',
          isHandsFreeActive
            ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40 shadow-[0_0_10px_rgba(16,185,129,0.25)] hover:bg-emerald-500/25'
            : 'text-zinc-500 hover:text-zinc-300 hover:bg-white/5 border border-white/5'
        )}
        title={
          isHandsFreeActive
            ? 'Hands-Free Voice is ON: Full-duplex listening — speak anytime, even over Morfeus, to interrupt naturally. Click to turn off.'
            : 'Enable Hands-Free Voice: Talk naturally like a human conversation and interrupt Morfeus anytime by speaking'
        }
      >
        <AudioLines size={13} className={cn(isHandsFreeActive && 'text-emerald-400 animate-pulse')} />
        <span>Hands-Free</span>
      </motion.button>
    </div>
  );
};
