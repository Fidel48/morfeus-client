/**
 * kokoroTts.ts
 *
 * Kokoro Neural TTS client for Morfeus.
 * Communicates with the local Kokoro neural TTS server running on port 8880.
 * Audio is synthesized with ONNX v1.0 weights and played natively via afplay on macOS.
 *
 * ⚠️ DO NOT modify the STT (speech-to-text) pipeline — this only handles TTS output.
 */

import { tauriApi } from './tauri';
import { useVoiceStore } from '@/stores/voiceStore';

// ── Voice registry ─────────────────────────────────────────────────────────────

export interface KokoroVoice {
  id: string;          // e.g. "af_heart" or "phonon_Harper"
  label: string;       // Display name e.g. "Heart" or "Harper"
  gender: 'female' | 'male';
  accent: 'American' | 'British';
  emoji?: string;
  description?: string;
  engine?: 'kokoro' | 'phonon';
}

export const PHONON_VOICES: KokoroVoice[] = [
  { id: 'phonon_Harper',  label: 'Harper',  gender: 'female', accent: 'American', description: 'Modern, confident & friendly', engine: 'phonon' },
  { id: 'phonon_Juniper', label: 'Juniper', gender: 'female', accent: 'American', description: 'Cheerful & warm presence',     engine: 'phonon' },
  { id: 'phonon_Zoey',    label: 'Zoey',    gender: 'female', accent: 'American', description: 'Playful & upbeat energy',      engine: 'phonon' },
  { id: 'phonon_Everly',  label: 'Everly',  gender: 'female', accent: 'American', description: 'Soft-edged & relaxed',         engine: 'phonon' },
  { id: 'phonon_Miles',   label: 'Miles',   gender: 'male',   accent: 'American', description: 'Resonant & decisive',          engine: 'phonon' },
  { id: 'phonon_Easton',  label: 'Easton',  gender: 'male',   accent: 'American', description: 'Punchy & crisp',               engine: 'phonon' },
  { id: 'phonon_Maeve',   label: 'Maeve',   gender: 'female', accent: 'British',  description: 'Sparky & attentive',           engine: 'phonon' },
  { id: 'phonon_Alfie',   label: 'Alfie',   gender: 'male',   accent: 'British',  description: 'Forward & clear',              engine: 'phonon' },
];

export const PHONON_EXTRA_VOICES: KokoroVoice[] = [
  { id: 'phonon_Hadley',   label: 'Hadley',   gender: 'female', accent: 'American', description: 'Even-toned & kind',       engine: 'phonon' },
  { id: 'phonon_Delia',    label: 'Delia',    gender: 'female', accent: 'American', description: 'Low & grounded',          engine: 'phonon' },
  { id: 'phonon_Micah',    label: 'Micah',    gender: 'male',   accent: 'American', description: 'Buoyant & high energy',   engine: 'phonon' },
  { id: 'phonon_Trevor',   label: 'Trevor',   gender: 'male',   accent: 'American', description: 'Warm mid-low core',       engine: 'phonon' },
  { id: 'phonon_Preston',  label: 'Preston',  gender: 'male',   accent: 'American', description: 'Focused & steady',        engine: 'phonon' },
  { id: 'phonon_Sterling', label: 'Sterling', gender: 'male',   accent: 'American', description: 'Warm theatrical flair',   engine: 'phonon' },
  { id: 'phonon_Freya',    label: 'Freya',    gender: 'female', accent: 'British',  description: 'Bright & confident',      engine: 'phonon' },
  { id: 'phonon_Pippa',    label: 'Pippa',    gender: 'female', accent: 'British',  description: 'Upbeat & enthusiastic',   engine: 'phonon' },
  { id: 'phonon_Hugh',     label: 'Hugh',     gender: 'male',   accent: 'British',  description: 'Soft & conversational',   engine: 'phonon' },
  { id: 'phonon_Edwin',    label: 'Edwin',    gender: 'male',   accent: 'British',  description: 'Firm & articulate',       engine: 'phonon' },
];

export const ALL_PHONON_VOICES: KokoroVoice[] = [...PHONON_VOICES, ...PHONON_EXTRA_VOICES];

export const KOKORO_VOICES: KokoroVoice[] = [
  { id: 'af_heart',   label: 'Heart',   gender: 'female', accent: 'American', emoji: '❤️' },
  { id: 'af_bella',   label: 'Bella',   gender: 'female', accent: 'American', emoji: '🌸' },
  { id: 'af_nicole',  label: 'Nicole',  gender: 'female', accent: 'American', emoji: '✨' },
  { id: 'af_sarah',   label: 'Sarah',   gender: 'female', accent: 'American', emoji: '🌿' },
  { id: 'af_sky',     label: 'Sky',     gender: 'female', accent: 'American', emoji: '🌤️' },
  { id: 'af_aoede',   label: 'Aoede',   gender: 'female', accent: 'American', emoji: '🎵' },
  { id: 'af_jessica', label: 'Jessica', gender: 'female', accent: 'American', emoji: '💫' },
  { id: 'af_kore',    label: 'Kore',    gender: 'female', accent: 'American', emoji: '🌙' },
  { id: 'af_river',   label: 'River',   gender: 'female', accent: 'American', emoji: '🏞️' },
  { id: 'am_adam',    label: 'Adam',    gender: 'male',   accent: 'American', emoji: '🎙️' },
  { id: 'am_echo',    label: 'Echo',    gender: 'male',   accent: 'American', emoji: '📡' },
  { id: 'am_eric',    label: 'Eric',    gender: 'male',   accent: 'American', emoji: '🔵' },
  { id: 'am_fenrir',  label: 'Fenrir',  gender: 'male',   accent: 'American', emoji: '🐺' },
  { id: 'am_liam',    label: 'Liam',    gender: 'male',   accent: 'American', emoji: '🧊' },
  { id: 'am_michael', label: 'Michael', gender: 'male',   accent: 'American', emoji: '🎧' },
  { id: 'am_onyx',    label: 'Onyx',    gender: 'male',   accent: 'American', emoji: '🖤' },
  { id: 'bf_emma',    label: 'Emma',    gender: 'female', accent: 'British',  emoji: '🫖' },
  { id: 'bf_alice',   label: 'Alice',   gender: 'female', accent: 'British',  emoji: '🌹' },
  { id: 'bf_isabella',label: 'Isabella',gender: 'female', accent: 'British',  emoji: '💜' },
  { id: 'bf_lily',    label: 'Lily',    gender: 'female', accent: 'British',  emoji: '🌷' },
  { id: 'bm_george',  label: 'George',  gender: 'male',   accent: 'British',  emoji: '🏰' },
  { id: 'bm_lewis',   label: 'Lewis',   gender: 'male',   accent: 'British',  emoji: '🎩' },
];

export const DEFAULT_KOKORO_VOICE = 'af_heart';

export type EngineState = 'idle' | 'loading' | 'ready' | 'error';

let _engineState: EngineState = 'idle';
let _engineError: string | null = null;
let _onStateChange: ((state: EngineState, err?: string) => void) | null = null;

export function setEngineStateCallback(cb: (state: EngineState, err?: string) => void) {
  _onStateChange = cb;
}

function notifyState(state: EngineState, err?: string) {
  _engineState = state;
  _engineError = err ?? null;
  _onStateChange?.(state, err);
}

export function getEngineState(): { state: EngineState; error: string | null } {
  return { state: _engineState, error: _engineError };
}

/**
 * Check if the Kokoro server is running, or launch it.
 */
export async function ensureKokoroServer(): Promise<boolean> {
  try {
    notifyState('loading');
    const running = await tauriApi.isKokoroRunning();
    if (running) {
      notifyState('ready');
      return true;
    }
    const started = await tauriApi.startKokoroServer();
    if (started) {
      notifyState('ready');
      return true;
    }
    notifyState('error', 'Server starting...');
    return false;
  } catch (err: any) {
    notifyState('error', String(err?.message ?? err));
    return false;
  }
}

/**
 * Regex matching a Sources / Resources / References / Citations section header
 * either at the start of a buffer (after previous sentences were drained) or after a newline.
 */
const SOURCES_SECTION_REGEX =
  /(?:^|\n)\s*(?:(?:#{1,6}\s*|\*{1,2}\s*)(?:Sources|Resources|References|Source Links|Citations)\b|(?:Sources|Resources|References|Source Links|Citations)\s*(?::|\n|$))/i;

/**
 * Clean markdown symbols, emojis, sources sections, and decorative icons from text so it reads naturally.
 * Sources and emojis remain visually in the chat UI,
 * but are stripped here so TTS engines never read out source links or symbols.
 */
export function cleanTextForSpeech(text: string): string {
  // Strip any Sources / Resources / References / Citations heading and everything after it
  let preCleaned = text.replace(
    /(?:^|\n)\s*(?:#{1,6}\s*|\*{1,2}\s*)?(?:Sources|Resources|References|Source Links|Citations)\s*\*{0,2}:?\s*(?:\n[\s\S]*)?$/i,
    ''
  );
  // Strip any individual source bullet lines like "- [Title](https://...)" or "1. [Title](https://...)"
  preCleaned = preCleaned.replace(
    /^\s*(?:[-*•+]|\d+[.)])\s*\[[^\]]+\]\(https?:\/\/[^)]+\)[^\n]*$/gim,
    ''
  );

  const trimmedPre = preCleaned.trim();
  if (!trimmedPre) {
    return '';
  }
  if (/^https?:\/\/\S+$/i.test(trimmedPre)) {
    return '';
  }

  let cleaned = preCleaned
    .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '') // Strip raw tool calls
    .replace(/<[^>]+>/g, ' ')                          // Strip HTML tags (<br>, <span>, etc.)
    .replace(/```[\s\S]*?```/g, '')                    // Remove code blocks
    .replace(/`[^`]+`/g, '')                           // Remove inline code
    .replace(/https?:\/\/\S+/gi, '')                   // Strip raw URLs so they are not spoken aloud
    .replace(/\[\^?\d+\]/g, '')                        // Strip citation footnotes like [1], [^1]
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')           // Links → title text only
    .replace(/\*{3,}/g, ' ')                           // Horizontal rules / dividers *** -> space
    .replace(/[-=_]{3,}/g, ' ')                        // Horizontal rules --- or === or ___ -> space
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')             // Bold italic ***text*** -> text
    .replace(/\*\*([^*]+)\*\*/g, '$1')                 // Bold **text** -> text
    .replace(/\*([^*]+)\*/g, '$1')                     // Italic *text* -> text
    .replace(/~~([^~]+)~~/g, '$1')                     // Strikethrough ~~text~~ -> text
    .replace(/_([^_]+)_/g, '$1')                       // Underscore italic _text_ -> text
    .replace(/#+\s*/g, '')                             // Headings # -> plain
    .replace(/>\s*/g, '')                              // Blockquotes >
    .replace(/^[-*+]\s+/gm, '')                        // List bullets
    .replace(/\*+/g, '')                               // Strip ANY remaining asterisks so TTS never speaks "asterisk"
    .replace(/~+/g, '')                                // Strip remaining tildes
    .replace(/_{2,}/g, ' ')                            // Strip remaining multiple underscores
    // Strip all Unicode emojis and pictographs (😊, 😂, 🎯, 🚀, 💡, 👍, etc.)
    .replace(/\p{Extended_Pictographic}/gu, '')
    // Strip dingbats, symbols, checkmarks, crosses (✅, ✔️, ❌, ⚠️, ☀️, etc.) and variation selectors
    .replace(/[\u{200D}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{25A0}-\u{25FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{2B50}-\u{2B55}\u{FE00}-\u{FE0F}]/gu, '')
    // Strip common ASCII emoticons (like :), :-), :D, XD, ^_^)
    .replace(/(?:^|\s)(?::[-~]?[)DPOdp(\\/]|;[-~]?[)Dp]|<3|\^_\^|[-_]{2,})(?=\s|$)/g, ' ')
    .replace(/\n{2,}/g, '. ')                          // Double newlines → pause
    .replace(/\n/g, ' ')
    .replace(/\s{2,}/g, ' ')                           // Collapse multiple spaces
    .trim();

  // If after stripping URLs and symbols nothing or only punctuation/symbols remain, skip
  if (/^[\s\d.,:;!?()[\]{}"'\\/-]*$/.test(cleaned)) {
    return '';
  }

  return cleaned;
}

let _previewGeneration = 0;

/**
 * Speak text using local Neural TTS (Kokoro / Phonon).
 * Only falls back to native OS speech if the local server is unreachable (never on cancel/stop).
 */
export async function kokoroSpeak(
  text: string,
  voiceId: string = DEFAULT_KOKORO_VOICE,
  rate: number = 1.0
): Promise<void> {
  const clean = cleanTextForSpeech(text);
  if (!clean) return;

  try {
    useVoiceStore.getState().setIsSpeaking(true);
    tauriApi.setAiSpeaking(true).catch(() => {});
    await tauriApi.kokoroSpeak(clean, voiceId, rate);
    notifyState('ready');
  } catch (err) {
    const errMsg = String(err || '');
    if (/tts-cancelled|tts-held/i.test(errMsg)) {
      return;
    }
    const isServerUnreachable = /error sending request|connection refused|tcp connect|connect error|failed to connect/i.test(errMsg);
    if (!isServerUnreachable || voiceId.startsWith('phonon_')) {
      console.warn('[Neural TTS] Playback aborted or failed (skipping OS say fallback):', errMsg);
      return;
    }
    console.warn('[Neural TTS] Local server unreachable, falling back to OS speech:', err);
    notifyState('error', 'Using system voice fallback');
    await tauriApi.speakText(clean, rate, voiceId);
  } finally {
    useVoiceStore.getState().setIsSpeaking(false);
    tauriApi.setAiSpeaking(false).catch(() => {});
  }
}

/**
 * Play a voice preview sample.
 */
export async function kokoroPreview(
  voiceId: string = DEFAULT_KOKORO_VOICE,
  rate: number = 1.0
): Promise<void> {
  const myGen = ++_previewGeneration;
  try {
    await tauriApi.kokoroPreview(voiceId, rate);
  } catch (err) {
    const errMsg = String(err || '');
    if (_previewGeneration !== myGen || /tts-cancelled|tts-held/i.test(errMsg)) {
      return;
    }
    const isServerUnreachable = /error sending request|connection refused|tcp connect|connect error|failed to connect/i.test(errMsg);
    if (!isServerUnreachable || voiceId.startsWith('phonon_')) {
      console.warn('[TTS Preview] Preview stopped or failed (no OS say fallback):', errMsg);
      return;
    }
    console.warn('[TTS Preview] Local server unreachable, falling back to OS speech:', err);
    const voice =
      KOKORO_VOICES.find(v => v.id === voiceId) ||
      ALL_PHONON_VOICES.find(v => v.id === voiceId);
    const phrase = `Hi, I'm ${voice?.label ?? 'your assistant'}. How can I help you today?`;
    await tauriApi.speakText(phrase, rate, voiceId);
  }
}

/**
 * Stop any currently playing audio immediately.
 */
export function kokoroStop(): void {
  _previewGeneration++;
  speechQueue.stop();
  tauriApi.stopSpeaking().catch(() => {});
  tauriApi.setAiSpeaking(false).catch(() => {});
  try {
    useVoiceStore.getState().setIsSpeaking(false);
  } catch {}
}

/**
 * Global interruption helper: instantly stops all audio playback,
 * purges queued speech sentences, and updates global voice store.
 * If abortChat is true, notifies chat to cancel streaming.
 */
export function interruptAiSpeech(abortChat = false): void {
  _previewGeneration++;
  speechQueue.stop();
  tauriApi.stopSpeaking().catch(() => {});
  tauriApi.setAiSpeaking(false).catch(() => {});
  tauriApi.setHandsfreeTtsHold(false).catch(() => {});
  try {
    useVoiceStore.getState().setIsSpeaking(false);
  } catch {}
  if (abortChat && typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('morfeus-interrupt-chat'));
  }
}

/**
 * Pre-warm the server on app boot.
 */
export function preloadKokoroEngine(): void {
  ensureKokoroServer().catch(() => {});
}

/**
 * Detects pure conversational stop/interruption phrases spoken while barging in over the AI
 * (e.g. "stop", "wait", "hold on", "quiet", "never mind") so the AI stops talking and
 * listens immediately instead of generating a new reply.
 */
export function isConversationalStopPhrase(text: string): boolean {
  const clean = (text || '')
    .trim()
    .toLowerCase()
    .replace(/^[.,!?;:\s]+|[.,!?;:\s]+$/g, '');
  if (!clean) return false;
  return /^(?:(?:hey\s+|ok(?:ay)?\s+|please\s+|morfeus\s+)*(?:stop|stop\s+talking|stop\s+speaking|wait|wait\s+a\s+second|wait\s+a\s+sec|hold\s+on|hold\s+up|quiet|be\s+quiet|silence|hush|shut\s+up|never\s*mind|cancel|pause|enough|that'?s\s+enough|alright\s+stop|all\s+right\s+stop))$/.test(
    clean
  );
}

/**
 * Secondary belt-and-suspenders echo guard for Hands-Free barge-in:
 * If a barge-in transcript is very short (1-4 words), is NOT a conversational stop phrase,
 * and every word matches what Morfeus was *just* speaking aloud, treat it as residual
 * speaker bleed so the AI never answers its own voice.
 */
export function isLikelySelfEcho(transcript: string, recentlySpoken: string): boolean {
  if (!transcript || !recentlySpoken) return false;
  if (isConversationalStopPhrase(transcript)) return false;

  const tokenize = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9\s']/g, ' ')
      .split(/\s+/)
      .map((w) => w.replace(/^'+|'+$/g, ''))
      .filter((w) => w.length >= 2);

  const txWords = tokenize(transcript);
  if (txWords.length === 0 || txWords.length > 4) return false;

  const aiWords = new Set(tokenize(recentlySpoken));
  if (aiWords.size === 0) return false;

  return txWords.every((w) => aiWords.has(w));
}

/**
 * Sentence-streaming speech queue for near-zero latency voice playback.
 * Synthesizes and plays sentence by sentence as tokens arrive from the LLM.
 * Supports instant pause/resume for Hands-Free human barge-in & false-alarm recovery.
 */
export class SpeechQueue {
  private queue: string[] = [];
  private isProcessing = false;
  private paused = false;
  private currentSentence: string | null = null;
  private recentlySpoken = '';
  private voice: string;
  private rate: number;
  private aborted = false;
  private textBuffer = '';
  private isFlushed = false;
  private reachedResources = false;
  private generation = 0;
  private hasEmittedFirstChunk = false;

  constructor(voice: string = DEFAULT_KOKORO_VOICE, rate: number = 1.0) {
    this.voice = voice;
    this.rate = rate;
  }

  public setVoice(voice: string) {
    this.voice = voice;
  }

  public setRate(rate: number) {
    this.rate = rate;
  }

  /**
   * Feed streaming tokens as they arrive from the LLM.
   * Extracts completed sentences and queues them for immediate playback.
   */
  public feedToken(token: string) {
    if (this.aborted || this.reachedResources) return;
    this.isFlushed = false;
    this.textBuffer += token;

    // Detect if model transitioned into the Sources/Resources/References section
    // (works whether preceded by a newline OR at index 0 right after the previous sentence was drained)
    const resourcesIndex = this.textBuffer.search(SOURCES_SECTION_REGEX);
    if (resourcesIndex !== -1) {
      // Discard text from sources onwards for speech
      this.textBuffer = this.textBuffer.slice(0, resourcesIndex);
      this.reachedResources = true;
      this.extractSentences(true);
      return;
    }

    // Also hold back if the buffer currently looks like a partial heading (e.g. "### " or "### Sour")
    // so we don't accidentally flush "###" or a half-streamed "Sources" heading before the word finishes.
    if (/^\s*(?:#{1,6}\s*|\*{1,2}\s*)?(?:s(?:o(?:u(?:r(?:c(?:e(?:s)?)?)?)?)?)?|r(?:e(?:s(?:o(?:u(?:r(?:c(?:e(?:s)?)?)?)?)?)?|f(?:e(?:r(?:e(?:n(?:c(?:e(?:s)?)?)?)?)?)?)?)?)?)?$/i.test(this.textBuffer)) {
      return;
    }

    this.extractSentences(false);
  }

  /**
   * Flush remaining text at the end of LLM generation.
   */
  public flush() {
    if (this.aborted) {
      this.notifyPlaybackComplete();
      return;
    }
    this.isFlushed = true;
    this.extractSentences(true);

    if (!this.isProcessing && this.queue.length === 0) {
      this.isFlushed = false;
      this.notifyPlaybackComplete();
    }
  }

  private notifyPlaybackComplete() {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('speech-playback-complete'));
    }
  }

  private extractSentences(flushAll: boolean) {
    // Strip completed code blocks immediately from the audio speech buffer
    this.textBuffer = this.textBuffer.replace(/```[\s\S]*?```/g, ' ');

    if (flushAll) {
      // Strip any unclosed trailing code block
      const remaining = this.textBuffer.replace(/```[\s\S]*/g, ' ').trim();
      if (remaining.length > 0) {
        this.push(remaining);
      }
      this.textBuffer = '';
      return;
    }

    // Check if we are currently inside an open markdown code block
    const codeBlockCount = (this.textBuffer.match(/```/g) || []).length;
    const isInsideCodeBlock = codeBlockCount % 2 !== 0;

    if (isInsideCodeBlock) {
      // Don't extract sentences while code block is still generating
      return;
    }

    // Eager first-chunk extraction for near-zero TTFB (Time to First Byte speech):
    // Rather than making the user wait for a 20-word sentence ending in a period,
    // dispatch the first opening clause (comma, colon, semicolon, dash) or word boundary
    // so speech starts vocalizing in ~400ms while the rest streams in the background.
    if (!this.hasEmittedFirstChunk) {
      const earlyClauseRegex = /([.!?]+(?:\s+|\n+)|[,;:—]+(?:\s+|\n+)|(?:\n+))/g;
      const earlyMatch = earlyClauseRegex.exec(this.textBuffer);
      if (earlyMatch && earlyMatch.index + earlyMatch[0].length >= 14) {
        const candidate = this.textBuffer.slice(0, earlyMatch.index + earlyMatch[0].length).trim();
        if (candidate.length >= 8 && !/\b(?:e\.g|i\.e|mr|mrs|dr|vs|v0|v1)\.$/i.test(candidate)) {
          this.hasEmittedFirstChunk = true;
          this.push(candidate);
          this.textBuffer = this.textBuffer.slice(earlyMatch.index + earlyMatch[0].length);
          return;
        }
      } else if (this.textBuffer.length >= 45) {
        const lastSpace = this.textBuffer.lastIndexOf(' ', 45);
        if (lastSpace >= 18) {
          const candidate = this.textBuffer.slice(0, lastSpace).trim();
          this.hasEmittedFirstChunk = true;
          this.push(candidate);
          this.textBuffer = this.textBuffer.slice(lastSpace);
          return;
        }
      }
    }

    // Standard sentence boundaries for subsequent chunks: [.!?] or double newline
    const sentenceRegex = /([.!?]+(?:\s+|\n+)|(?:\n\n+))/g;
    let match: RegExpExecArray | null;
    let lastIndex = 0;

    while ((match = sentenceRegex.exec(this.textBuffer)) !== null) {
      const candidate = this.textBuffer.slice(lastIndex, match.index + match[0].length).trim();
      
      // Basic abbreviation guard: avoid splitting on "e.g.", "i.e.", "v0.", etc.
      if (candidate.length >= 3 && !/\b(?:e\.g|i\.e|mr|mrs|dr|vs|v0|v1)\.$/i.test(candidate)) {
        this.hasEmittedFirstChunk = true;
        this.push(candidate);
        lastIndex = match.index + match[0].length;
      }
    }

    if (lastIndex > 0) {
      this.textBuffer = this.textBuffer.slice(lastIndex);
    }
  }

  public push(text: string) {
    if (this.aborted) return;
    const clean = cleanTextForSpeech(text);
    if (!clean || clean.length < 2) return;
    this.queue.push(clean);
    if (!this.isProcessing && !this.paused) {
      this.processQueue();
    }
  }

  /**
   * Immediately pause playback (used when Hands-Free detects human barge-in).
   * Preserves the interrupted sentence & remaining queue so `resume()` can
   * pick right back up if the barge-in turns out to be a false alarm (cough/noise).
   */
  public pause() {
    if (this.paused || this.aborted) return;
    this.paused = true;
    this.generation++;
    this.isProcessing = false;
    if (this.currentSentence) {
      this.queue.unshift(this.currentSentence);
      this.currentSentence = null;
    }
    try {
      useVoiceStore.getState().setIsSpeaking(false);
      tauriApi.setAiSpeaking(false).catch(() => {});
    } catch {}
    tauriApi.stopSpeaking().catch(() => {});
  }

  /**
   * Resume a paused speech queue (e.g. after a barge-in false alarm).
   */
  public resume() {
    if (!this.paused || this.aborted) return;
    this.paused = false;
    tauriApi.setHandsfreeTtsHold(false).catch(() => {});
    if (this.queue.length > 0) {
      this.processQueue();
    } else if (this.isFlushed) {
      this.isFlushed = false;
      this.notifyPlaybackComplete();
    }
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public getRecentlySpoken(): string {
    return this.recentlySpoken;
  }

  private async processQueue() {
    if (this.isProcessing || this.aborted || this.paused) return;
    this.isProcessing = true;
    const currentGen = this.generation;
    try {
      useVoiceStore.getState().setIsSpeaking(true);
      tauriApi.setAiSpeaking(true).catch(() => {});
    } catch {}

    while (this.queue.length > 0 && !this.aborted && !this.paused && this.generation === currentGen) {
      const sentence = this.queue.shift();
      if (!sentence) continue;
      this.currentSentence = sentence;
      this.recentlySpoken = `${this.recentlySpoken} ${sentence}`.trim().slice(-240);

      try {
        await tauriApi.kokoroSpeak(sentence, this.voice, this.rate);
        if (this.generation === currentGen) {
          this.currentSentence = null;
        }
      } catch (err) {
        const errMsg = String(err || '');
        if (/tts-held/i.test(errMsg)) {
          // Rust Hands-Free engine held TTS because the user is speaking.
          // Re-queue sentence and pause cleanly without falling back to OS `say`.
          if (!this.aborted && this.generation === currentGen) {
            this.queue.unshift(sentence);
            this.currentSentence = null;
            this.paused = true;
            this.isProcessing = false;
          }
          try {
            useVoiceStore.getState().setIsSpeaking(false);
            tauriApi.setAiSpeaking(false).catch(() => {});
          } catch {}
          return;
        }
        if (/tts-cancelled/i.test(errMsg) || this.aborted || this.paused || this.generation !== currentGen) {
          // Playback was explicitly stopped/cancelled — exit cleanly without advancing or falling back to `say`!
          if (this.generation === currentGen) {
            this.currentSentence = null;
            this.isProcessing = false;
          }
          try {
            useVoiceStore.getState().setIsSpeaking(false);
            tauriApi.setAiSpeaking(false).catch(() => {});
          } catch {}
          return;
        }
        const isServerUnreachable = /error sending request|connection refused|tcp connect|connect error|failed to connect/i.test(errMsg);
        if (!isServerUnreachable || this.voice.startsWith('phonon_')) {
          console.warn('[SpeechQueue] Neural TTS error (skipping OS say fallback so a second voice never overlaps):', errMsg);
          if (this.generation === currentGen) {
            this.currentSentence = null;
          }
          continue;
        }
        console.warn('[SpeechQueue] Local TTS server unreachable, falling back to OS speech:', err);
        try {
          await tauriApi.speakText(sentence, this.rate, this.voice);
          if (this.generation === currentGen) {
            this.currentSentence = null;
          }
        } catch (fallbackErr) {
          if (/tts-held/i.test(String(fallbackErr || ''))) {
            if (!this.aborted && this.generation === currentGen) {
              this.queue.unshift(sentence);
              this.currentSentence = null;
              this.paused = true;
              this.isProcessing = false;
            }
            try {
              useVoiceStore.getState().setIsSpeaking(false);
              tauriApi.setAiSpeaking(false).catch(() => {});
            } catch {}
            return;
          }
        }
      }

      if (this.aborted || this.paused || this.generation !== currentGen) break;
    }

    if (this.generation === currentGen) {
      this.isProcessing = false;
      this.currentSentence = null;
      try {
        useVoiceStore.getState().setIsSpeaking(false);
        tauriApi.setAiSpeaking(false).catch(() => {});
      } catch {}
    }

    if (this.isFlushed && this.queue.length === 0 && !this.aborted && !this.paused && this.generation === currentGen) {
      this.isFlushed = false;
      this.notifyPlaybackComplete();
    }
  }

  public stop() {
    this.generation++;
    this.aborted = true;
    this.paused = false;
    this.currentSentence = null;
    this.isFlushed = false;
    this.reachedResources = false;
    this.hasEmittedFirstChunk = false;
    this.queue = [];
    this.textBuffer = '';
    this.isProcessing = false;
    try {
      useVoiceStore.getState().setIsSpeaking(false);
      tauriApi.setAiSpeaking(false).catch(() => {});
    } catch {}
    tauriApi.stopSpeaking().catch(() => {});
  }

  public reset() {
    this.generation++;
    this.aborted = false;
    this.paused = false;
    this.currentSentence = null;
    this.recentlySpoken = '';
    this.isFlushed = false;
    this.reachedResources = false;
    this.hasEmittedFirstChunk = false;
    this.queue = [];
    this.textBuffer = '';
    this.isProcessing = false;
  }
}

export const speechQueue = new SpeechQueue();
