"""Local BGM workflows for Stable Audio 3 Medium and YuE2."""

from pathlib import Path
import secrets
from uuid import uuid4

from image_engine import ROOT, RUNTIME, run_workflow, start

MODELS = {
    "sa3": ("Stable-Audio-3-medium", "model.safetensors", "t5gemma_b_b_ul2_encoder_only.safetensors"),
    "yue2": ("Yue2", "yue2_3b_int8_convrot.safetensors"),
}


def graph_builder():
    graph = {}

    def node(kind, **inputs):
        key = str(len(graph) + 1)
        graph[key] = {"class_type": kind, "inputs": inputs}
        return [key, 0]

    return graph, node


def generate(data, report):
    import soundfile as sf
    from engine import check, number
    from yue_score import instrumental_score, parse

    model = data.get("model", "yue2")
    if model not in MODELS:
        raise ValueError("请选择 Stable Audio 3 Medium 或 YuE2。")
    description = data["prompt"].strip()
    if not description:
        raise ValueError("请填写音乐描述。")
    duration = number(data.get("duration", 60), "时长", 5, 180)
    seed = number(data.get("seed", secrets.randbits(32)), "种子", 0, 2**32 - 1, int)
    score = data.get("abc", "").strip()
    if len(score) > 60000:
        raise ValueError("ABC 乐谱不能超过 60,000 字符。")
    if model == "yue2" and score:
        parsed = parse(score)
        if parsed.voices["Vocal"].notes or not parsed.voices["Ins"].notes:
            raise ValueError("BGM 乐谱应把旋律写在 Ins 声部，Vocal 声部仅保留休止符和和弦。")
        score += "\n"
    folder, checkpoint, *encoder = MODELS[model]
    start(report, (checkpoint, *encoder), ROOT.parent / "Models" / folder, family=model)
    style = f"Instrumental game background music. {description} No singing, speech or choir. Length: {duration:g} seconds."
    if model == "yue2" and not score:
        plan, add = graph_builder()
        ckpt = add("CheckpointLoaderSimple", ckpt_name=checkpoint)
        abc = add("YuE2GenerateABC", clip=[ckpt[0], 1], style=style,
                  lyrics="[Intro]\n\n[Verse]\n\n[Chorus]\n\n[Outro]", seed=seed,
                  mode="full", max_abc_tokens=2400, temperature=0.7, top_p=0.9, top_k=30,
                  repetition_penalty=1.005, penalty_window=100)
        preview = add("PreviewAny", source=abc)
        raw = run_workflow(plan, preview[0], report, "YuE2 正在生成 ABC 乐谱…")["text"][0]
        score = instrumental_score(raw, duration)

    graph, node = graph_builder()
    ckpt = node("CheckpointLoaderSimple", ckpt_name=checkpoint)
    if model == "sa3":
        clip = node("CLIPLoader", clip_name=encoder[0], type="stable_audio", device="default")
        positive = node("CLIPTextEncode", clip=clip, text=style)
        negative = node("CLIPTextEncode", clip=clip, text="")
        positive = node("ConditioningStableAudio", positive=positive, negative=negative,
                        seconds_start=0.0, seconds_total=duration)
        negative = [positive[0], 1]
        latent = node("EmptyLatentAudio", seconds=duration, batch_size=1)
        steps, sampler, scheduler = 8, "lcm", "simple"
    else:
        positive = node("YuE2GenerateMusic", clip=[ckpt[0], 1], style=style,
                        lyrics="", abc=score, seed=seed, mode="full", max_duration=duration,
                        temperature=1.0, top_p=0.95, top_k=100, repetition_penalty=1.2)
        negative = node("ConditioningZeroOut", conditioning=positive)
        latent = node("EmptyYuE2LatentAudio", seconds=[positive[0], 1], batch_size=1)
        steps, sampler, scheduler = 32, "dpm_2", "sgm_uniform"
    samples = node("KSampler", model=ckpt, positive=positive, negative=negative,
                   latent_image=latent, seed=seed, steps=steps, cfg=1.0,
                   sampler_name=sampler, scheduler=scheduler, denoise=1.0)
    audio = node("VAEDecodeAudio", samples=samples, vae=[ckpt[0], 2])
    save = node("SaveAudioAdvanced", audio=audio, filename_prefix=f"acme-{uuid4().hex}", format="flac")
    rendered = run_workflow(graph, save[0], report, "正在生成和解码音乐…")["audio"][0]
    path = RUNTIME / "temp" / rendered["filename"]
    out = Path(data["out"])
    try:
        samples, rate = sf.read(path, dtype="float32", always_2d=True)
        with out.open("xb") as file:
            sf.write(file, samples[:round(duration * rate)], rate, format="WAV", subtype="PCM_16")
    finally:
        path.unlink()
    result = check(out, {"waveform": True}) | {
        "model": model, "seed": seed, "prompt": description, "requested_duration": duration,
    }
    if model == "yue2":
        result["abc"] = score
    return result
