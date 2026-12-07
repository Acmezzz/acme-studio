"""MOSS-Image presets and a private local image process."""

import atexit
from base64 import b64decode
from io import BytesIO
import json
import math
import os
from pathlib import Path
import secrets
import socket
import subprocess
import time
from urllib.error import HTTPError, URLError
from urllib.request import ProxyHandler, Request, build_opener
from uuid import uuid4


ROOT = Path(__file__).resolve().parents[1]
RUNTIME = ROOT / "Image Runtime"
TEXT_TEMPLATE = RUNTIME / "python/Lib/site-packages/comfyui_workflow_templates_json/templates/image_moss_image_t2i.json"
MODEL_DIR = ROOT.parent / "Models/MOSS-Image"
MODEL_PATHS_CONFIG = ROOT / "src/image-model-paths.yaml"
ENCODER = "text_encoders/qwen3.5_9b_w4a8_gptq.safetensors"
MODELS = (
    "diffusion_models/moss_image_sft_int8_convrot.safetensors",
    ENCODER,
    "vae/flux2-vae.safetensors",
)
FLUX_MODELS = ("flux3-image-klein-int8-convrot.safetensors",
               "qwen3vl_4b_int8_convrot.safetensors", "flux2-vae.safetensors")
MIN_AREA = 512 ** 2
MAX_AREA = 2 * 1024 ** 2
SIZES = {"square": (1024, 1024), "portrait": (768, 1344), "landscape": (1344, 768)}
NEGATIVE = "worst quality, bad anatomy, watermark, jpeg artifact"
TEXT_SAMPLING = dict(steps=25, cfg=3.0, sampler_name="er_sde", scheduler="beta")
HTTP = build_opener(ProxyHandler({}))
_process = None
_url = ""
_family = None


def is_running():
    return _process is not None and _process.poll() is None


def active_family():
    return _family if is_running() else None


def stop():
    global _process
    if _process is not None:
        _process.terminate()
        _process.wait()
        _process = None


atexit.register(stop)


def request(path, data=None):
    body = json.dumps(data).encode() if data is not None else None
    headers = {"Content-Type": "application/json"} if body is not None else {}
    try:
        with HTTP.open(Request(_url + path, data=body, headers=headers), timeout=30) as response:
            return json.load(response)
    except HTTPError as error:
        details = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"图像引擎拒绝了请求：{details[:1400]}") from None


def start(report, models=MODELS, model_dir=MODEL_DIR, family="image"):
    global _process, _url, _family
    for name in models:
        if not (model_dir / name).is_file():
            raise FileNotFoundError(f"找不到本地权重：{model_dir / name}")
    if active_family() == family:
        return
    if is_running():
        stop()
    python = RUNTIME / "python/python.exe"
    core = RUNTIME / "core"
    if not python.is_file():
        raise FileNotFoundError("找不到内置图像引擎。请保留 Studio 旁的 Image Runtime 文件夹。")
    with socket.socket() as port_socket:
        port_socket.bind(("127.0.0.1", 0))
        port = port_socket.getsockname()[1]
    _url = f"http://127.0.0.1:{port}"
    report("正在启动本地推理引擎…")
    frontend = RUNTIME / "headless"
    frontend.mkdir(exist_ok=True)
    with (RUNTIME / "engine.log").open("w", encoding="utf-8") as log:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        environment = {**os.environ, "PYTHONUTF8": "1", "HF_HUB_OFFLINE": "1"}
        _process = subprocess.Popen(
            [str(python), "-s", "-B", str(core / "main.py"), "--listen", "127.0.0.1",
             "--port", str(port), "--base-directory", str(RUNTIME),
             "--output-directory", str(RUNTIME / "temp"),
             "--front-end-root", str(frontend),
             "--extra-model-paths-config", str(MODEL_PATHS_CONFIG), "--offline", "--disable-assets",
             "--disable-auto-launch", "--disable-all-custom-nodes"],
            cwd=core, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            creationflags=flags, env=environment,
        )
    _family = family
    for _ in range(160):
        if _process.poll() is not None:
            break
        try:
            request("/system_stats")
            return
        except (URLError, TimeoutError):
            time.sleep(0.5)
    stop()
    raise RuntimeError(f"图像引擎未能启动。日志：{RUNTIME / 'engine.log'}")


def layout_prompt(prompt, boxes, width, height):
    items = []
    for box in boxes:
        x, y, w, h = (int(box[key]) for key in ("x", "y", "w", "h"))
        if not (0 <= x < x + w <= 100 and 0 <= y < y + h <= 100):
            raise ValueError("版式框必须位于画布内。")
        kind = box["kind"]
        text = box["text"].strip()
        if kind not in ("text", "object") or not text:
            raise ValueError("请填入每个版式框的文字或物体描述。")
        # Same centred YXYX coordinates as the installed MOSSImageLayoutPrompt template.
        item = {"label": kind, "caption": box.get("caption", "").strip() or text,
                "bbox": [y * height // 100 - height // 2, x * width // 100 - width // 2,
                         ((y + h) * height + 99) // 100 - height // 2,
                         ((x + w) * width + 99) // 100 - width // 2]}
        if kind == "text":
            item["text"] = text
        items.append(item)
    if not items:
        raise ValueError("请先添加一个版式框。")
    return {"summary": {"caption": prompt}, "items": items,
            "bbox_coord_space": "abs_centralized", "bbox_format": "yxyx"}


def image_size(data):
    if "width" in data or "height" in data:
        width, height = data.get("width"), data.get("height")
    else:
        width, height = SIZES[data.get("ratio", "square")]
    if any(type(size) is not int or not 16 <= size <= 16384 or size % 16 for size in (width, height)):
        raise ValueError("宽和高须为 16–16384 像素之间的 16 的倍数。")
    if not MIN_AREA <= width * height <= MAX_AREA:
        raise ValueError("图像总像素量须在 0.25–2 M 内。")
    return width, height


def workflow(prompt, width, height, seed, *, negative_prompt=None, steps=None, slg=True, references=()):
    graph = {}

    def node(kind, **inputs):
        key = str(len(graph) + 1)
        graph[key] = {"class_type": kind, "inputs": inputs}
        return [key, 0]

    model, encoder, decoder = (Path(name).name for name in (FLUX_MODELS if references else MODELS))
    unet = node("UNETLoader", unet_name=model, weight_dtype="default")
    clip = node("CLIPLoader", clip_name=encoder, type="flux3" if references else "moss_image", device="default")
    vae = node("VAELoader", vae_name=decoder)
    latent = node("EmptyFlux2LatentImage", width=width, height=height, batch_size=1)
    sampling = (dict(steps=16, cfg=1.0, sampler_name="euler", scheduler="simple")
                if references else TEXT_SAMPLING.copy())
    if steps is not None:
        sampling["steps"] = steps
    positive = node("CLIPTextEncode", clip=clip, text=prompt)
    negative = node("CLIPTextEncode", clip=clip, text=NEGATIVE if negative_prompt is None else negative_prompt)
    if references:
        conditioned = node("ReferenceMultiLatent", positive=positive, negative=negative, vae=vae,
                           resolution="keep resolution", **{
                               f"images.image{i}": node("LoadImage", image=name)
                               for i, name in enumerate(references)
                           })
        positive, negative = conditioned, [conditioned[0], 1]
    elif slg:
        unet = node("SkipLayerGuidanceDiTSimple", model=unet, double_layers="", single_layers="22",
                    start_percent=0.0, end_percent=0.5)
    samples = node("KSampler", model=unet, positive=positive, negative=negative, latent_image=latent,
                   seed=seed, denoise=1.0, **sampling)
    preview = node("SaveImage", images=node("VAEDecode", samples=samples, vae=vae),
                   filename_prefix=f"acme-{uuid4().hex}")
    return graph, preview[0]


def edit(data, report):
    from PIL import Image, ImageChops, ImageDraw, ImageOps
    from tempfile import TemporaryDirectory

    prompt = data.get("prompt", "")
    regions = data.get("regions", [])
    lock_outside = data.get("lock_outside", True)
    if not isinstance(prompt, str) or not isinstance(regions, list) or not isinstance(lock_outside, bool):
        raise ValueError("编辑指令或区域设置格式有误。")
    prompt = prompt.strip()
    if not prompt and not regions:
        raise ValueError("请填写要做的改动。")
    edit_prompt = prompt
    if regions:
        rows = []
        instructions = []
        for index, region in enumerate(regions, 1):
            if not isinstance(region, dict):
                raise ValueError(f"编辑区域 {index} 格式有误。")
            x, y, w, h = (region.get(key) for key in ("x", "y", "w", "h"))
            if any(type(value) is not int for value in (x, y, w, h)) or not (
                0 <= x < x + w <= 100 and 0 <= y < y + h <= 100
            ):
                raise ValueError(f"编辑区域 {index} 必须位于画布内。")
            text = region.get("text")
            if not isinstance(text, str) or not text.strip():
                raise ValueError(f"请填写编辑区域 {index} 的改动。")
            text = text.strip()
            obj_id = f"obj_{index}"
            # Same normalized YXYX box table as the bundled Flux3LayoutPrompt node.
            rows.append({"id": obj_id, "bbox": [10 * y, 10 * x, 10 * (y + h), 10 * (x + w)], "desc": text})
            instructions.append(f"In <{obj_id}>, {text}")
        edit_prompt = " ".join(part for part in ("Edit <ref_image_0>.", prompt, *instructions) if part)
        if lock_outside:
            edit_prompt += " Keep everything outside the specified regions unchanged."
        edit_prompt += " " + json.dumps(rows, ensure_ascii=False)
    sources = data.get("references", [])
    if not 1 <= len(sources) <= 4:
        raise ValueError("请选择一张原图，最多再添加三张参考图。")
    steps = data.get("steps", 16)
    if type(steps) is not int or not 1 <= steps <= 100:
        raise ValueError("采样步数须为 1–100 之间的整数。")
    seed = int(data["seed"]) if data.get("seed") is not None else secrets.randbits(32)
    if not 0 <= seed < 2**32:
        raise ValueError("种子超出范围。")
    out = Path(data["out"]).resolve()
    inputs = RUNTIME / "input"
    inputs.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="acme-edit-", dir=inputs) as folder:
        names = []
        for index, source in enumerate(sources):
            original = source.get("source_path") or BytesIO(b64decode(source["source"], validate=True))
            with Image.open(original, formats=("PNG", "JPEG", "WEBP")) as image:
                rgba = ImageOps.exif_transpose(image).convert("RGBA")
            image = Image.new("RGB", rgba.size, "#FF00FF")
            image.paste(rgba, mask=rgba.getchannel("A"))
            factor = min(1, math.sqrt(1024**2 / (image.width * image.height)))
            size = tuple(max(16, round(dimension * factor / 16) * 16) for dimension in image.size)
            if size != image.size:
                image = image.resize(size, Image.Resampling.LANCZOS)
            path = Path(folder) / f"reference-{index}.png"
            image.save(path)
            names.append(path.relative_to(inputs).as_posix())
            if index == 0:
                width, height = size
                base = image
        start(report, FLUX_MODELS, ROOT.parent / "Models/Flux-3-Image-klein", family="flux3")
        graph, preview = workflow(edit_prompt, width, height, seed, steps=steps, negative_prompt="", references=names)
        result = run_workflow(graph, preview, report, "正在编辑图像…")
        rendered = RUNTIME / "temp" / result["images"][0]["filename"]
        if regions and lock_outside:
            mask = Image.new("L", base.size)
            for region in regions:
                x, y, w, h = (region[key] for key in ("x", "y", "w", "h"))
                left, top, right, bottom = (round(x * width / 100), round(y * height / 100),
                                            round((x + w) * width / 100), round((y + h) * height / 100))
                if left == right or top == bottom:
                    continue
                size = right - left, bottom - top
                feather = min(12, round(min(size) * 0.04))
                region_mask = Image.new("L", size, 255)
                draw = ImageDraw.Draw(region_mask)
                edges = (-feather if left == 0 else 0, -feather if top == 0 else 0,
                         size[0] - 1 + (feather if right == width else 0),
                         size[1] - 1 + (feather if bottom == height else 0))
                for inset in range(feather):
                    draw.rectangle((edges[0] + inset, edges[1] + inset, edges[2] - inset, edges[3] - inset),
                                   outline=round(255 * inset / feather))
                area = (left, top, right, bottom)
                mask.paste(ImageChops.lighter(mask.crop(area), region_mask), area)
            with Image.open(rendered) as image:
                Image.composite(image.convert("RGB"), base, mask).save(out)
            rendered.unlink()
        else:
            rendered.rename(out)
    return {"path": str(out), "width": width, "height": height, "seed": seed, "model": "flux3",
            "prompts": {"positive": prompt, "negative": "", "mode": "edit"},
            "recipe": {"width": width, "height": height, "seed": seed, "steps": steps,
                       "regions": regions, "lock_outside": lock_outside}}


def run_workflow(graph, output, report, stage, timeout=1200):
    job = request("/prompt", {"prompt": graph})["prompt_id"]
    report(stage)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        info = request("/history/" + job).get(job)
        if info is not None:
            result = info.get("outputs", {}).get(output)
            if result:
                return result
            messages = info.get("status", {}).get("messages", [])
            detail = next((body.get("exception_message") for tag, body in messages
                           if tag == "execution_error"), None)
            raise RuntimeError(detail or f"图像引擎未返回结果。日志：{RUNTIME / 'engine.log'}")
        time.sleep(1)
    stop()
    raise TimeoutError("图像引擎响应超时，请重试。")


def enhance_prompt(prompt, report):
    template = json.loads(TEXT_TEMPLATE.read_text(encoding="utf-8"))
    nodes = template["definitions"]["subgraphs"][0]["nodes"]
    settings = next(n["widgets_values_named"] for n in nodes if n["type"] == "TextGenerateV2")
    system = next(n["widgets_values"][0] for n in nodes if n.get("title") == "Text (System prompt)")
    graph = {
        "1": {"class_type": "CLIPLoader", "inputs": {
            "clip_name": Path(MODELS[1]).name, "type": "moss_image", "device": "default"}},
        "2": {"class_type": "TextGenerateV2", "inputs": {
            **settings, "thinking": True, "clip": ["1", 0], "prompt": prompt, "system_prompt": system}},
        "3": {"class_type": "PreviewAny", "inputs": {"source": ["2", 0]}},
    }
    result = run_workflow(graph, "3", report, "正在增强提示词…")
    enhanced = result["text"][0].strip()
    if not enhanced or enhanced == "None":
        raise RuntimeError("提示词增强没有返回文本，请重试。")
    return enhanced


def generate(data, report):
    mode = data["mode"]
    if mode not in ("text", "layout"):
        raise ValueError("不支持的图像生成模式。")
    prompt = data["prompt"].strip()
    if not prompt:
        raise ValueError("请填写图像描述。")
    width, height = image_size(data)
    steps = data.get("steps")
    if steps is not None and (type(steps) is not int or not 1 <= steps <= 10000):
        raise ValueError("迭代次数须为 1–10000 之间的整数。")
    layout = layout_prompt(prompt, data["boxes"], width, height) if mode == "layout" else None
    out = Path(data["out"]).resolve()
    if out.suffix.lower() != ".png" or out.exists():
        raise ValueError("输出应为新的 PNG 文件。")
    seed = int(data["seed"]) if data.get("seed") is not None else secrets.randbits(32)
    if not 0 <= seed < 2**32:
        raise ValueError("种子超出范围。")
    start(report)
    negative = data.get("negative_prompt", NEGATIVE)
    prompts = {"positive": data["prompt"], "negative": negative, "mode": mode}
    if data.get("enhance"):
        prompt = enhance_prompt(prompt, report)
    if layout is not None:
        layout["summary"]["caption"] = prompt
        prompt = json.dumps(layout, ensure_ascii=False)
    graph, preview = workflow(prompt, width, height, seed, negative_prompt=negative, steps=steps,
                              slg=data.get("slg", True))
    result = run_workflow(graph, preview, report, "正在加载权重或生成图像…")
    rendered = RUNTIME / "temp" / result["images"][0]["filename"]
    out.parent.mkdir(parents=True, exist_ok=True)
    rendered.rename(out)
    recipe = {"width": width, "height": height, "seed": seed,
              "steps": TEXT_SAMPLING["steps"] if steps is None else steps,
              "slg": data.get("slg", True), "enhance": bool(data.get("enhance")),
              "boxes": data["boxes"] if mode == "layout" else []}
    return {"path": str(out), "width": width, "height": height, "seed": seed, "prompts": prompts,
            "recipe": recipe}
