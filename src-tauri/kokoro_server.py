"""
kokoro_server.py - Local Multi-Engine Neural TTS Server for Morfeus (Kokoro + Gradium Phonon)

Provides a lightweight, OpenAI-compatible local text-to-speech HTTP server on port 8880.
Supports:
  - Kokoro v1.0 ONNX voices (`af_*`, `am_*`, `bf_*`, `bm_*`)
  - Gradium Phonon Natural English voices (`phonon_*`, Apache-2.0, built on Kyutai's Mimi)
"""

import io
import os
import sys
import threading
import urllib.request
from pathlib import Path

MODEL_FILENAME = "kokoro-v1.0.onnx"
VOICES_FILENAME = "voices-v1.0.bin"
MODEL_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/kokoro-v1.0.onnx"
VOICES_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/voices-v1.0.bin"


def resolve_kokoro_model_paths() -> tuple[Path, Path]:
    home = Path.home()
    candidates: list[Path] = []

    env_dir = os.environ.get("MORFEUS_KOKORO_MODEL_DIR")
    if env_dir:
        candidates.append(Path(env_dir))

    script_base = Path(__file__).resolve().parent.parent
    candidates.extend([
        script_base / "models" / "kokoro",
        Path(__file__).resolve().parent / "models" / "kokoro",
        home / ".morfeus" / "models" / "kokoro",
        home / "Library" / "Application Support" / "com.morfeus.app" / "models" / "kokoro",
        home / "Documents" / "projects" / "morfeus" / "models" / "kokoro",
        home / "projects" / "morfeus" / "models" / "kokoro",
        home / "Desktop" / "morfeus" / "models" / "kokoro",
    ])

    for folder in candidates:
        m_path = folder / MODEL_FILENAME
        v_path = folder / VOICES_FILENAME
        if m_path.exists() and v_path.exists():
            return m_path, v_path

    # Fallback: auto-download model files into ~/.morfeus/models/kokoro for standalone packaged installs
    target_dir = home / ".morfeus" / "models" / "kokoro"
    target_dir.mkdir(parents=True, exist_ok=True)
    m_path = target_dir / MODEL_FILENAME
    v_path = target_dir / VOICES_FILENAME

    try:
        if not m_path.exists():
            print(f"[TTS Server] Downloading {MODEL_FILENAME} to {m_path}...", file=sys.stderr)
            tmp_m = target_dir / f"{MODEL_FILENAME}.part"
            urllib.request.urlretrieve(MODEL_URL, str(tmp_m))
            tmp_m.replace(m_path)
        if not v_path.exists():
            print(f"[TTS Server] Downloading {VOICES_FILENAME} to {v_path}...", file=sys.stderr)
            tmp_v = target_dir / f"{VOICES_FILENAME}.part"
            urllib.request.urlretrieve(VOICES_URL, str(tmp_v))
            tmp_v.replace(v_path)
    except Exception as dl_err:
        print(f"[TTS Server] Failed to auto-download Kokoro model files: {dl_err}", file=sys.stderr)

    return m_path, v_path


MODEL_PATH, VOICES_PATH = resolve_kokoro_model_paths()

if not MODEL_PATH.exists() or not VOICES_PATH.exists():
    print(f"[TTS Server] Error: Kokoro model files not found at {MODEL_PATH} or {VOICES_PATH}", file=sys.stderr)
    sys.exit(1)

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response
from pydantic import BaseModel
import soundfile as sf
from kokoro_onnx import Kokoro

try:
    import ptts as _ptts_module
    PHONON_AVAILABLE = True
except Exception as _ptts_err:
    _ptts_module = None
    PHONON_AVAILABLE = False
    print(f"[TTS Server] Phonon (ptts) package not installed: {_ptts_err}", file=sys.stderr)

_phonon_tts = None
_phonon_lock = threading.Lock()


def is_phonon_cached_on_disk() -> bool:
    if _phonon_tts is not None:
        return True
    hf_home = Path(os.environ.get("HF_HOME", str(Path.home() / ".cache" / "huggingface")))
    model_cache = hf_home / "hub" / "models--gradium--phonon-31m-en" / "snapshots"
    if model_cache.exists():
        try:
            return any(model_cache.iterdir())
        except Exception:
            return False
    return False


def get_phonon_tts():
    global _phonon_tts
    if not PHONON_AVAILABLE or _ptts_module is None:
        raise RuntimeError("Phonon (ptts) package is not available in this Python environment.")
    if _phonon_tts is not None:
        return _phonon_tts
    with _phonon_lock:
        if _phonon_tts is None:
            print("[TTS Server] Loading Gradium Phonon (phonon-31m-en q8 + voice catalog)...", file=sys.stderr)
            _phonon_tts = _ptts_module.TTS(
                lang="en",
                quant="q8",
                voice_catalog=_ptts_module.DEFAULT_VOICE_CATALOG,
            )
            print("[TTS Server] Gradium Phonon initialized successfully!", file=sys.stderr)
    return _phonon_tts


print(f"[TTS Server] Initializing Kokoro TTS from {MODEL_PATH}...")
kokoro = Kokoro(str(MODEL_PATH), str(VOICES_PATH))
print("[TTS Server] Kokoro TTS initialized successfully!")

app = FastAPI(title="Morfeus Neural TTS Server (Kokoro + Phonon)")

# Allow all origins (for Tauri frontend)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


class SpeechRequest(BaseModel):
    input: str
    voice: str = "af_heart"
    speed: float = 1.0
    lang: str = "en-us"


class PreviewRequest(BaseModel):
    voice: str = "af_heart"
    speed: float = 1.0


@app.get("/health")
def health():
    return {
        "status": "ok",
        "model": "kokoro-v1.0",
        "default_voice": "af_heart",
        "phonon": {
            "available": PHONON_AVAILABLE,
            "installed": is_phonon_cached_on_disk(),
            "loaded": _phonon_tts is not None,
        },
    }


@app.post("/v1/phonon/install")
def install_phonon():
    if not PHONON_AVAILABLE:
        raise HTTPException(
            status_code=503,
            detail="Phonon runtime (ptts) is not available. Ensure uv is installed and restart the TTS engine.",
        )
    try:
        get_phonon_tts()
        return {
            "status": "ok",
            "available": True,
            "installed": True,
            "loaded": True,
        }
    except Exception as e:
        print(f"[TTS Server] Phonon install error: {e}", file=sys.stderr)
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/v1/voices")
def list_voices():
    kokoro_voices = [
        "af_heart", "af_bella", "af_nicole", "af_sarah", "af_sky",
        "af_aoede", "af_jessica", "af_kore", "af_river",
        "am_adam", "am_echo", "am_eric", "am_fenrir", "am_liam", "am_michael", "am_onyx", "am_puck",
        "bf_emma", "bf_alice", "bf_isabella", "bf_lily",
        "bm_george", "bm_lewis", "bm_daniel", "bm_fable",
    ]
    phonon_voices = [
        "phonon_Harper", "phonon_Juniper", "phonon_Zoey", "phonon_Everly",
        "phonon_Miles", "phonon_Easton", "phonon_Maeve", "phonon_Alfie",
        "phonon_Hadley", "phonon_Delia", "phonon_Micah", "phonon_Trevor",
        "phonon_Preston", "phonon_Sterling", "phonon_Freya", "phonon_Pippa",
        "phonon_Hugh", "phonon_Edwin",
    ]
    return {"voices": kokoro_voices, "phonon_voices": phonon_voices}


def synthesize_to_wav_bytes(text: str, voice: str, speed: float = 1.0) -> bytes:
    if voice.startswith("phonon_"):
        phonon_name = voice[len("phonon_"):] or "Harper"
        tts = get_phonon_tts()
        with _phonon_lock:
            samples = tts.synth(text, voice=phonon_name)
        buffer = io.BytesIO()
        sf.write(buffer, samples, tts.sample_rate, format="WAV")
        return buffer.getvalue()

    # Kokoro path: determine language from voice prefix: af_ / am_ -> en-us, bf_ / bm_ -> en-gb
    lang = "en-gb" if voice.startswith("b") else "en-us"
    samples, sample_rate = kokoro.create(text, voice=voice, speed=speed, lang=lang)
    buffer = io.BytesIO()
    sf.write(buffer, samples, sample_rate, format="WAV")
    return buffer.getvalue()


@app.post("/v1/audio/speech")
def create_speech(req: SpeechRequest):
    if not req.input.strip():
        raise HTTPException(status_code=400, detail="Text input is required")
    try:
        wav_bytes = synthesize_to_wav_bytes(req.input, req.voice, req.speed)
        return Response(content=wav_bytes, media_type="audio/wav")
    except Exception as e:
        print(f"[TTS Server] Speech generation error: {e}", file=sys.stderr)
        raise HTTPException(status_code=500, detail=str(e))


@app.post("/preview")
def preview_voice(req: PreviewRequest):
    if req.voice.startswith("phonon_"):
        voice_name = req.voice[len("phonon_"):]
    else:
        voice_name = req.voice.split("_")[-1].capitalize()
    phrase = f"Hello! I am {voice_name}, your Morfeus AI voice."
    try:
        wav_bytes = synthesize_to_wav_bytes(phrase, req.voice, req.speed)
        return Response(content=wav_bytes, media_type="audio/wav")
    except Exception as e:
        print(f"[TTS Server] Preview error: {e}", file=sys.stderr)
        raise HTTPException(status_code=500, detail=str(e))


if __name__ == "__main__":
    import uvicorn
    port = int(os.environ.get("KOKORO_PORT", 8880))
    print(f"[TTS Server] Starting HTTP server on http://127.0.0.1:{port}")
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
