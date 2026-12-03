import argparse
import io
import json
import os
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Lock, Timer
import traceback
import webbrowser

ROOT = Path(__file__).resolve().parent
MODEL_DIR = ROOT.parent / "stabilityai--stable-audio-3-small-sfx"
HOST = "127.0.0.1"
PORT = 8766
model = None
gpu = Lock()


def make_wav(prompt, duration):
    global model
    os.environ["HF_HUB_OFFLINE"] = "1"
    import soundfile as sf
    import torch
    from stable_audio_3 import StableAudioModel
    from stable_audio_3.loading_utils import load_diffusion_cond

    if model is None:
        config = json.loads((MODEL_DIR / "model_config.json").read_text(encoding="utf-8"))
        # The shipped config references Hugging Face; both sets of weights are already here.
        for entry in config["model"]["conditioning"]["configs"]:
            if entry["type"] == "t5gemma":
                entry["config"]["model_path"] = str(MODEL_DIR / entry["config"].pop("subfolder"))
                entry["config"].pop("repo_id", None)
        device = "cuda" if torch.cuda.is_available() else "cpu"
        print(f"Loading local model on {device} …", flush=True)
        loaded = load_diffusion_cond(
            config, str(MODEL_DIR / "model.safetensors"), device=device, model_half=device == "cuda"
        )
        loaded.use_lora = False
        model = StableAudioModel(loaded, config, device, device == "cuda")

    audio = model.generate(prompt=prompt, duration=duration)[0].float().cpu().numpy().T
    out = io.BytesIO()
    sf.write(out, audio, model.model_config["sample_rate"], format="WAV", subtype="PCM_16")
    return out.getvalue()


class Handler(BaseHTTPRequestHandler):
    def reply(self, code, content_type, body):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def error(self, code, message):
        self.reply(code, "text/plain; charset=utf-8", message.encode("utf-8"))

    def do_GET(self):
        if self.path == "/":
            self.reply(200, "text/html; charset=utf-8", (ROOT / "index.html").read_bytes())
        else:
            self.send_error(404)

    def do_POST(self):
        if self.path != "/generate":
            self.send_error(404)
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
            if self.headers.get_content_type() != "application/json" or not 0 < length <= 8192:
                raise ValueError()
            data = json.loads(self.rfile.read(length))
            prompt = data["prompt"].strip()
            duration = float(data["duration"])
            if not 0 < len(prompt) <= 500 or not 0.5 <= duration <= 30:
                raise ValueError()
        except (ValueError, TypeError, KeyError, AttributeError):
            self.error(400, "请填写声音描述（最多 500 字），并输入 0.5 到 30 秒的时长。")
            return

        if not gpu.acquire(blocking=False):
            self.error(409, "正在生成另一段音效，请等它完成。")
            return
        try:
            wav = make_wav(prompt, duration)
        except Exception as exc:
            traceback.print_exc()
            self.error(500, f"生成失败：{exc}")
            return
        finally:
            gpu.release()
        self.reply(200, "audio/wav", wav)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--no-browser", action="store_true")
    args = parser.parse_args()
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        url = f"http://{HOST}:{PORT}/"
        print(f"BIRD AUDIO — {url}", flush=True)
        if not args.no_browser:
            Timer(0.25, webbrowser.open, args=(url,)).start()
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
