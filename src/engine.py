import argparse
from contextlib import redirect_stdout
from datetime import datetime
import json
import math
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
MODEL_DIR = ROOT.parent / "Models/MOSS-SoundEffect-v2.0"
DEFAULTS = {
    "prompt": "", "negative_prompt": "", "duration": 10.0, "steps": 100,
    "seed": 0, "count": 1, "out": "",
}
NUMBERS = {
    "duration": (0.1, 30), "steps": (50, 150), "seed": (0, 4294967295), "count": (1, 16),
}
_model = None
_gpu_lease = None


def number(value, name, lo, hi, kind=float):
    try:
        n = float(value)
        if not lo <= n <= hi or (kind is int and not n.is_integer()):
            raise ValueError()
        return kind(n)
    except (ValueError, TypeError, OverflowError):
        raise ValueError(f"{name} 必须在 {lo} 到 {hi} 之间" + ("，且为整数。" if kind is int else "。")) from None


def options(data):
    extra = data.keys() - DEFAULTS.keys()
    if extra:
        raise ValueError("未知参数：" + ", ".join(sorted(extra)))
    p = DEFAULTS | data
    for key, (lo, hi) in NUMBERS.items():
        p[key] = number(p[key], key, lo, hi, type(DEFAULTS[key]))
    for key in ("prompt", "negative_prompt", "out"):
        p[key] = str(p[key] or "").strip()
    if not p["prompt"]:
        raise ValueError("请输入声音描述。")
    return p


def read_audio(path):
    import soundfile as sf

    audio, rate = sf.read(path, dtype="float32", always_2d=True)
    if not len(audio) or not 1 <= audio.shape[1] <= 2:
        raise ValueError("只支持有音频内容的单声道或双声道文件。")
    return audio, rate


def dbfs(value):
    return round(20 * math.log10(value), 2) if value > 0 else None


def check(path, request=None):
    import numpy as np
    import soundfile as sf

    p = request or {}
    path = Path(path).resolve()
    info = sf.info(path)
    samples, rate = read_audio(path)
    threshold = number(p.get("silence_dbfs", -45), "silence_dbfs", -100, -1)
    volume = np.max(np.abs(samples), axis=1)
    # 10 ms windows stop isolated sub-threshold samples from hiding silent tails.
    width = max(1, rate // 100)
    windows = np.maximum.reduceat(volume, np.arange(0, len(volume), width))
    active = np.flatnonzero(windows >= 10 ** (threshold / 20))
    seconds = len(volume) / rate
    lead, tail = (active[0] * width / rate, max(0, len(volume) - (active[-1] + 1) * width) / rate) if active.size else (seconds, seconds)
    clipped = int(np.count_nonzero(volume >= 32767 / 32768))
    issues = []
    if not active.size:
        issues.append("below_silence_threshold")
    if clipped:
        issues.append("full_scale_samples")
    if info.format not in ("WAV", "WAVEX"):
        issues.append("not_wav")
    if p.get("expect_duration") is not None and abs(seconds - p["expect_duration"]) > p.get("tolerance", 0.05) + 1e-9:
        issues.append("duration_mismatch")
    if p.get("expect_rate") is not None and rate != p["expect_rate"]:
        issues.append("sample_rate_mismatch")
    if p.get("expect_channels") is not None and info.channels != p["expect_channels"]:
        issues.append("channel_count_mismatch")
    if p.get("max_leading_silence") is not None and lead > p["max_leading_silence"]:
        issues.append("leading_silence_too_long")
    if p.get("max_trailing_silence") is not None and tail > p["max_trailing_silence"]:
        issues.append("trailing_silence_too_long")
    result = {
        "path": str(path), "format": info.format, "subtype": info.subtype,
        "sample_rate": rate, "channels": info.channels, "frames": len(samples), "duration": round(seconds, 6),
        "peak_dbfs": dbfs(float(volume.max())), "rms_dbfs": dbfs(float(np.sqrt(np.mean(samples ** 2)))),
        "clipped_frames": clipped, "silence_dbfs": threshold,
        "leading_silence": round(lead, 3), "trailing_silence": round(tail, 3),
        "loop_jump_dbfs": dbfs(float(np.abs(samples[-1] - samples[0]).max())),
        "pass": not issues, "issues": issues,
    }
    if p.get("waveform"):
        result["waveform"] = [round(float(v.max()), 4) for v in np.array_split(volume, min(160, len(volume)))]
    return result


def local_model(report):
    global _model
    from image_engine import stop

    stop()
    if _model is None:
        if not (MODEL_DIR / "model_index.json").is_file():
            raise FileNotFoundError(f"找不到 MOSS 模型：{MODEL_DIR}")
        report("正在加载本地模型…")
        os.environ["HF_HUB_OFFLINE"] = "1"
        # Match the upstream inference script; skip Triton compilation on Windows.
        os.environ.setdefault("TORCHDYNAMO_DISABLE", "1")
        import torch

        if not torch.cuda.is_available():
            raise ValueError("CUDA 不可用，请检查 NVIDIA 驱动和 PyTorch 环境。")
        from moss_loader import load_pipeline

        _model = load_pipeline(MODEL_DIR, report)
    return _model


def generate(data, report, waveform=False):
    p = options(data)
    import numpy as np
    import soundfile as sf

    out = Path(p["out"]).resolve() if p["out"] else ROOT / "Outputs" / ("sfx-" + datetime.now().strftime("%Y%m%d-%H%M%S-%f") + ".wav")
    if out.suffix.lower() != ".wav":
        raise ValueError("输出路径应以 .wav 结尾。")
    paths = [out] if p["count"] == 1 else [out.with_stem(f"{out.stem}-{i:02}") for i in range(1, p["count"] + 1)]
    if any(path.exists() for path in paths):
        raise FileExistsError("已有同名 WAV，请换一个名称或输出目录。")

    model = local_model(report)
    from moss_loader import synthesize

    out.parent.mkdir(parents=True, exist_ok=True)
    results = []
    for index, path in enumerate(paths):
        seed = (p["seed"] + index) % (2 ** 32)
        report("正在准备音效…")

        def progress(timesteps):
            for step, timestep in enumerate(timesteps, 1):
                report(f"生成音效 · {step}/{p['steps']} 步")
                yield timestep
            report("正在解码音频…")

        samples = synthesize(
            model, report,
            prompt=p["prompt"], negative_prompt=p["negative_prompt"],
            seconds=p["duration"], num_inference_steps=p["steps"], seed=seed,
            progress_bar_cmd=progress,
        )
        y = samples.float().cpu().numpy().T
        if not np.isfinite(y).all():
            raise ValueError("模型生成了无效音频，请调整提示词或时长后再试。")
        with path.open("xb") as output:
            sf.write(output, y, model.sample_rate, format="WAV", subtype="PCM_16")
        results.append(check(path, {"waveform": waveform}) | {"seed": seed})
    return {"results": results}


def upscale_image(data, report):
    from image_engine import RUNTIME

    python = RUNTIME / "python/python.exe"
    if not python.is_file():
        raise FileNotFoundError("找不到内置图像引擎。请保留 Image Runtime 文件夹。")
    with subprocess.Popen(
        [str(python), "-X", "utf8", str(ROOT / "src/upscale.py")],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding="utf-8",
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        env={**os.environ, "HF_HUB_OFFLINE": "1"},
    ) as child:
        child.stdin.write(encode(data) + "\n")
        child.stdin.close()
        for line in child.stdout:
            reply = json.loads(line)
            if "progress" in reply:
                report(reply["progress"])
            elif reply["ok"]:
                del reply["ok"]
                return reply
            else:
                raise RuntimeError(reply["error"])
        raise RuntimeError("Kandinsky 图像引擎意外退出。")


def dispatch(action, data, report):
    global _model
    if action == "model_status":
        return {"model": model_status()}
    if action == "preview_layout":
        from layout_preview import preview_layout

        return preview_layout(data)
    if action in ("image_generate", "image_edit", "music_generate", "generate", "studio_generate", "upscale") and "pixelate" in sys.modules:
        sys.modules["pixelate"].release_gpu()
    if action in ("image_generate", "image_edit", "music_generate", "pixelate", "upscale"):
        if _model is not None:
            import gc
            import torch

            _model = None
            gc.collect()
            torch.cuda.empty_cache()
        if action == "music_generate":
            from music_engine import generate as generate_music
            return generate_music(data, report)
        if action in ("pixelate", "upscale"):
            from image_engine import stop
            stop()
        if action == "pixelate":
            from pixelate import generate as process_image
        elif action == "upscale":
            process_image = upscale_image
        elif action == "image_edit":
            from image_engine import edit as process_image
        else:
            from image_engine import generate as process_image
        result = process_image(data, report)
        from PIL import Image

        out = Path(data["out"])
        with Image.open(out) as image:
            image.thumbnail((96, 96), Image.Resampling.LANCZOS)
            image.save(out.with_name("thumb.png"))
        return result
    if action == "generate":
        return generate(data, report)
    if action == "check":
        return check(data["path"], data)
    if action == "studio_generate":
        return generate(data, report, waveform=True)
    raise ValueError("未知命令：" + action)


def encode(result):
    return json.dumps(result, ensure_ascii=True, allow_nan=False)


def run(action, request, emit=None):
    try:
        with redirect_stdout(sys.stderr):
            result = dispatch(action, request, emit or (lambda _: None))
        return {"ok": True, **result}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


def probe_gpu():
    if _gpu_lease is not None:
        return "local"
    try:
        handle = open_gpu_lease()
    except OSError:
        return "external"
    handle.close()
    return "idle"


def open_gpu_lease():
    import msvcrt

    path = ROOT / ".acme-gpu.lock"
    with path.open("ab") as marker:
        if marker.tell() == 0:
            marker.write(b"\0")
    handle = path.open("r+b")
    try:
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        handle.close()
        raise
    return handle


def claim_gpu():
    global _gpu_lease
    if _gpu_lease is not None:
        return
    try:
        _gpu_lease = open_gpu_lease()
    except OSError:
        raise RuntimeError("另一会话正在保留模型。请在桌面点「释放显存」，或调用 release_engine 后重试。") from None


def model_status():
    lease = probe_gpu()
    if lease != "local":
        return lease
    if _model is not None:
        return "audio"
    image = sys.modules.get("image_engine")
    if image is not None and (family := image.active_family()) is not None:
        return family
    pixel = sys.modules.get("pixelate")
    if pixel is not None and pixel.is_loaded():
        return "pixel"
    return "reserved"


def serve():
    global _gpu_lease
    wire = sys.stdout
    print(encode({"pid": os.getpid()}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            action = req["action"]
            if action in ("generate", "studio_generate", "image_generate", "image_edit", "music_generate", "pixelate", "upscale"):
                claim_gpu()
            result = run(action, req["data"], lambda progress: print(encode({"progress": progress}), file=wire, flush=True))
            if action == "upscale" and model_status() == "reserved":
                _gpu_lease.close()
                _gpu_lease = None
        except (OSError, RuntimeError, ValueError, KeyError, TypeError) as exc:
            result = {"ok": False, "error": str(exc)}
        print(encode(result), flush=True)


def main():
    parser = argparse.ArgumentParser(prog="BIRD Audio CLI")
    sub = parser.add_subparsers(dest="command", required=True)
    gen = sub.add_parser("generate", help="生成 WAV 并返回路径、种子和检查指标")
    gen.add_argument("--request", type=Path, help="UTF-8 JSON 参数文件；用 - 从 stdin 读取")
    gen.add_argument("--prompt")
    gen.add_argument("--negative-prompt")
    gen.add_argument("--duration", type=float)
    gen.add_argument("--steps", type=int)
    gen.add_argument("--seed", type=int)
    gen.add_argument("--out")
    ck = sub.add_parser("check", help="检查 WAV；有检查问题时退出码为 2")
    ck.add_argument("path")
    ck.add_argument("--waveform", action="store_true")
    ck.add_argument("--silence-dbfs", type=float, default=-45)
    ck.add_argument("--expect-duration", type=float)
    ck.add_argument("--tolerance", type=float, default=0.05)
    ck.add_argument("--expect-rate", type=int)
    ck.add_argument("--expect-channels", type=int, choices=[1, 2])
    ck.add_argument("--max-leading-silence", type=float)
    ck.add_argument("--max-trailing-silence", type=float)
    sub.add_parser("model-status", help=argparse.SUPPRESS)
    sub.add_parser("schema", help="查看生成参数、默认值及可选范围")
    sub.add_parser("serve", help=argparse.SUPPRESS)
    args = vars(parser.parse_args())
    command = args.pop("command")
    if command == "serve":
        serve()
        return 0
    if command == "model-status":
        result = run("model_status", {})
    elif command == "schema":
        result = {"ok": True, "defaults": DEFAULTS, "numeric_ranges": NUMBERS}
    elif command == "generate":
        try:
            path = args.pop("request")
            body = (sys.stdin.read() if str(path) == "-" else path.read_text(encoding="utf-8-sig")) if path else "{}"
            params = json.loads(body)
            if not isinstance(params, dict):
                raise ValueError("参数文件必须是 JSON 对象。")
            params.update({key: value for key, value in args.items() if value is not None})
            claim_gpu()
            result = run(command, params)
        except (OSError, RuntimeError, ValueError) as exc:
            result = {"ok": False, "error": str(exc)}
    else:
        result = run(command, args)
    print(encode(result))
    return 1 if not result["ok"] else 2 if result.get("pass") is False else 0


if __name__ == "__main__":
    sys.exit(main())
