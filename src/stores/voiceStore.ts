import { create } from 'zustand';
import { VoiceStatus } from '@/types';

export type HandsFreePhase =
  | 'stopped'
  | 'listening'
  | 'user_speaking'
  | 'barge_in'
  | 'transcribing'
  | 'ai_speaking'
  | 'paused';

interface VoiceStore {
  status: VoiceStatus;
  isSpeaking: boolean;
  transcript: string;
  isAutoSpeak: boolean;
  availableVoices: string[];
  selectedVoice: string;
  ttsRate: number;
  micAvailable: boolean;
  waveformData: number[];
  handsFreePhase: HandsFreePhase;
  micLevel: number;
  handsFreeNotice: string | null;

  setStatus: (status: VoiceStatus) => void;
  setIsSpeaking: (isSpeaking: boolean) => void;
  setTranscript: (transcript: string) => void;
  setAutoSpeak: (enabled: boolean) => void;
  setAvailableVoices: (voices: string[]) => void;
  setSelectedVoice: (voice: string) => void;
  setTtsRate: (rate: number) => void;
  setMicAvailable: (available: boolean) => void;
  updateWaveform: (data: number[]) => void;
  setHandsFreePhase: (phase: HandsFreePhase) => void;
  setMicLevel: (level: number) => void;
  setHandsFreeNotice: (notice: string | null) => void;
  clearTranscript: () => void;
}

export const useVoiceStore = create<VoiceStore>((set) => ({
  status: 'idle',
  isSpeaking: false,
  transcript: '',
  isAutoSpeak: false,
  availableVoices: [],
  selectedVoice: '',
  ttsRate: 1.0,
  micAvailable: false,
  waveformData: new Array(20).fill(0),
  handsFreePhase: 'stopped',
  micLevel: 0,
  handsFreeNotice: null,

  setStatus: (status) => set({ status }),
  setIsSpeaking: (isSpeaking) => set({ isSpeaking }),
  setTranscript: (transcript) => set({ transcript }),
  setAutoSpeak: (isAutoSpeak) => set({ isAutoSpeak }),
  setAvailableVoices: (availableVoices) => set({ availableVoices }),
  setSelectedVoice: (selectedVoice) => set({ selectedVoice }),
  setTtsRate: (ttsRate) => set({ ttsRate }),
  setMicAvailable: (micAvailable) => set({ micAvailable }),
  updateWaveform: (waveformData) => set({ waveformData }),
  setHandsFreePhase: (handsFreePhase) => set({ handsFreePhase }),
  setMicLevel: (micLevel) => set({ micLevel }),
  setHandsFreeNotice: (handsFreeNotice) => set({ handsFreeNotice }),
  clearTranscript: () => set({ transcript: '' }),
}));
