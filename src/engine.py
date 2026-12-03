import argparse
from contextlib import redirect_stdout
from datetime import datetime
import gc
import json
import math
import os
from pathlib import Path
import re
import secrets
import sys

ROOT = Path(__file__).resolve().parents[1]
MODEL_DIR = ROOT.parent / "stabilityai--stable-audio-3-small-sfx"
DEFAULTS = {
    "prompt": "", "negative_prompt": "", "mode": "text", "reference": "",
    "duration": 2.0, "steps": 8, "cfg_scale": 1.0, "seed": -1, "count": 1,
    "sampler": "auto", "apg_scale": 1.0, "cfg_min": 0.0, "cfg_max": 1.0,
    "padding_seconds": 6.0, "chunked_decode": "auto", "device": "cuda",
    "precision": "fp16", "truncate": True, "init_noise_level": 0.6, "ranges": "",
    "out": "", "sample_rate": 44100,
    "channels": 2, "subtype": "PCM_16", "normalize_dbfs": "", "fade_in_ms": 0,
    "fade_out_ms": 0,
}
NUMBERS = {
    "duration": (0.1, 120), "steps": (1, 128), "cfg_scale": (0, 30),
    "seed": (-1, 4294967295), "count": (1, 16), "apg_scale": (0, 4),
    "cfg_min": (0, 1), "cfg_max": (0, 1), "padding_seconds": (0, 20),
    "init_noise_level": (0.01, 1),
    "fade_in_ms": (0, 10000), "fade_out_ms": (0, 10000),
}
CHOICES = {
    "mode": ("text", "variation", "inpaint", "continue"),
    "sampler": ("auto", "pingpong", "euler", "dpmpp"),
    "chunked_decode": ("auto", "on", "off"), "device": ("auto", "cuda", "cpu"),
    "precision": ("auto", "fp32", "fp16"), "sample_rate": (22050, 32000, 44100, 48000),
    "channels": (1, 2), "subtype": ("PCM_16", "PCM_24", "FLOAT"),
}
_model = None
_model_key = None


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
    for key, choices in CHOICES.items():
        v = str(p[key]) if isinstance(choices[0], str) else number(p[key], key, min(choices), max(choices), int)
        if v not in choices:
            raise ValueError(f"{key} 只接受 {', '.join(map(str, choices))}。")
        p[key] = v
    if not isinstance(p["truncate"], bool):
        raise ValueError("truncate 必须是布尔值。")
    for key in ("prompt", "negative_prompt", "reference", "ranges", "out"):
        p[key] = str(p[key] or "").strip()
    if p["negative_prompt"] and p["cfg_scale"] == 1:
        raise ValueError("CFG 为 1 时不会应用负面提示词，请调高 CFG，例如 3。")
    if p["cfg_min"] > p["cfg_max"]:
        raise ValueError("CFG 区间起点不能大于终点。")
    if p["mode"] == "text" and not p["prompt"]:
        raise ValueError("请输入声音描述。")
    if p["mode"] != "text" and not p["reference"]:
        raise ValueError("这个模式需要参考音频。")
    if p["normalize_dbfs"] not in ("", None):
        p["normalize_dbfs"] = number(p["normalize_dbfs"], "normalize_dbfs", -36, 0)
    else:
        p["normalize_dbfs"] = None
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


def local_model(p, report):
    global _model, _model_key
    os.environ["HF_HUB_OFFLINE"] = "1"
    import torch
    from stable_audio_3 import StableAudioModel
    from stable_audio_3.loading_utils import load_diffusion_cond

    device = ("cuda" if torch.cuda.is_available() else "cpu") if p["device"] == "auto" else p["device"]
    if device == "cuda" and not torch.cuda.is_available():
        raise ValueError("CUDA 不可用，请检查 NVIDIA 驱动和 PyTorch 环境。")
    if device == "cpu" and p["precision"] == "fp16":
        raise ValueError("CPU 请使用自动精度或 FP32。")
    half = device == "cuda" and p["precision"] != "fp32"
    key = device, half
    if key != _model_key:
        report(f"正在从磁盘加载模型 · {device.upper()} / {'FP16' if half else 'FP32'}")
        _model = _model_key = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        config = json.loads((MODEL_DIR / "model_config.json").read_text(encoding="utf-8"))
        for entry in config["model"]["conditioning"]["configs"]:
            if entry["type"] == "t5gemma":
                entry["config"]["model_path"] = str(MODEL_DIR / entry["config"].pop("subfolder"))
                entry["config"].pop("repo_id", None)
        model = load_diffusion_cond(config, str(MODEL_DIR / "model.safetensors"), device=device, model_half=half)
        model.use_lora = False
        model.lora_names = []
        loaded = StableAudioModel(model, config, device, half)
        _model, _model_key = loaded, key
    return _model


def edit_ranges(text, seconds):
    if not text:
        raise ValueError("请输入要重做的起止位置，例如 0.5:1.5。")
    pairs = []
    for item in re.split(r"[,，;；]", text):
        try:
            a, b = map(float, item.strip().split(":"))
        except ValueError:
            raise ValueError("重做区间格式为 起点:终点，例如 0.5:1.5, 2:3。") from None
        if not 0 <= a < b <= seconds:
            raise ValueError("重做区间必须在 0 到输出总时长之间，起点小于终点。")
        pairs.append((a, b))
    return list(zip(*pairs))


def generate(data, report, waveform=False):
    p = options(data)
    import numpy as np
    import soundfile as sf
    import torch
    from torchaudio.functional import resample

    out = Path(p["out"]).resolve() if p["out"] else ROOT / "Outputs" / ("sfx-" + datetime.now().strftime("%Y%m%d-%H%M%S-%f") + ".wav")
    if out.suffix.lower() != ".wav":
        raise ValueError("输出路径应以 .wav 结尾。")
    paths = [out] if p["count"] == 1 else [out.with_stem(f"{out.stem}-{i:02}") for i in range(1, p["count"] + 1)]
    if any(path.exists() for path in paths):
        raise FileExistsError("已有同名 WAV，请换一个名称或输出目录。")

    ref = {}
    if p["mode"] != "text":
        samples, rate = read_audio(p["reference"])
        audio = (rate, torch.from_numpy(samples.T.copy()))
        if p["mode"] == "variation":
            ref = {"init_audio": audio, "init_noise_level": p["init_noise_level"]}
        else:
            if p["mode"] == "continue":
                end = len(samples) / rate
                if p["duration"] <= end:
                    raise ValueError(f"续写的总时长必须大于原音频（{end:.3f} 秒）。")
                starts, ends = [end], [p["duration"]]
            else:
                starts, ends = edit_ranges(p["ranges"], p["duration"])
            ref = {"inpaint_audio": audio, "inpaint_mask_start_seconds": list(starts), "inpaint_mask_end_seconds": list(ends)}

    model = local_model(p, report)
    rate = model.model_config["sample_rate"]
    out.parent.mkdir(parents=True, exist_ok=True)
    results = []
    for index, path in enumerate(paths):
        seed = secrets.randbits(32) if p["seed"] == -1 else (p["seed"] + index) % (2 ** 32)
        call = lambda state: report(f"生成 {index+1}/{len(paths)} · 采样 {state['i']+1}/{p['steps']}")
        y = model.generate(
            prompt=p["prompt"], negative_prompt=p["negative_prompt"] or None,
            duration=p["duration"], steps=p["steps"], cfg_scale=p["cfg_scale"], seed=seed,
            sampler_type=None if p["sampler"] == "auto" else p["sampler"],
            apg_scale=p["apg_scale"], cfg_interval=(p["cfg_min"], p["cfg_max"]),
            duration_padding_sec=p["padding_seconds"], truncate_output_to_duration=p["truncate"],
            chunked_decode={"auto": None, "on": True, "off": False}[p["chunked_decode"]],
            disable_tqdm=True, callback=call, **ref,
        )[0].float().cpu()
        if p["channels"] == 1:
            y = y.mean(dim=0, keepdim=True)
        if p["sample_rate"] != rate:
            y = resample(y, rate, p["sample_rate"])
        if p["truncate"]:
            frames = round(p["duration"] * p["sample_rate"])
            y = y[:, :frames]
            if y.shape[1] < frames:
                y = torch.nn.functional.pad(y, (0, frames - y.shape[1]))
        y = y.numpy().T
        if not np.isfinite(y).all():
            raise ValueError("生成结果含无效采样，请换个种子再试。")
        for key, reverse in (("fade_in_ms", False), ("fade_out_ms", True)):
            n = min(len(y), round(p[key] * p["sample_rate"] / 1000))
            if n:
                (y[::-1] if reverse else y)[:n] *= np.linspace(0, 1, n, dtype=np.float32)[:, None]
        peak = float(np.abs(y).max())
        if peak and p["normalize_dbfs"] is not None:
            y *= 10 ** (p["normalize_dbfs"] / 20) / peak
        with path.open("xb") as output:
            sf.write(output, y, p["sample_rate"], format="WAV", subtype=p["subtype"])
        results.append(check(path, {"waveform": waveform}) | {"seed": seed})
    return {"results": results}


def dispatch(action, data, report):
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


def serve():
    wire = sys.stdout
    print(encode({"pid": os.getpid()}), flush=True)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            result = run(req["action"], req["data"], lambda progress: print(encode({"progress": progress}), file=wire, flush=True))
        except (ValueError, KeyError, TypeError) as exc:
            result = {"ok": False, "error": str(exc)}
        print(encode(result), flush=True)


def main():
    parser = argparse.ArgumentParser(prog="BIRD Audio CLI")
    sub = parser.add_subparsers(dest="command", required=True)
    gen = sub.add_parser("generate", help="生成 WAV 并返回路径、种子和检查指标")
    gen.add_argument("--request", type=Path, help="UTF-8 JSON 参数文件；用 - 从 stdin 读取")
    gen.add_argument("--prompt")
    gen.add_argument("--duration", type=float)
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
    sub.add_parser("schema", help="查看生成参数、默认值及可选范围")
    sub.add_parser("serve", help=argparse.SUPPRESS)
    args = vars(parser.parse_args())
    command = args.pop("command")
    if command == "serve":
        serve()
        return 0
    if command == "schema":
        result = {"ok": True, "defaults": DEFAULTS, "choices": CHOICES, "numeric_ranges": NUMBERS}
    elif command == "generate":
        try:
            path = args.pop("request")
            body = (sys.stdin.read() if str(path) == "-" else path.read_text(encoding="utf-8-sig")) if path else "{}"
            params = json.loads(body)
            if not isinstance(params, dict):
                raise ValueError("参数文件必须是 JSON 对象。")
            params.update({key: value for key, value in args.items() if value is not None})
            result = run(command, params)
        except (OSError, ValueError) as exc:
            result = {"ok": False, "error": str(exc)}
    else:
        result = run(command, args)
    print(encode(result))
    return 1 if not result["ok"] else 2 if result.get("pass") is False else 0


if __name__ == "__main__":
    sys.exit(main())
