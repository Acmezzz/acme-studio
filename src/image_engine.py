"""MOSS-Image presets and a private local image process."""

import atexit
from base64 import b64decode
import json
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
MODELS = (
    "diffusion_models/moss_image_sft_int8_convrot.safetensors",
    "text_encoders/qwen3.5_9b_w4a8_gptq.safetensors",
    "vae/flux2-vae.safetensors",
    "loras/moss_image_edit_lora_rank_64_bf16.safetensors",
)
MIN_AREA = 512 ** 2
MAX_AREA = 2 * 1024 ** 2
SIZES = {"square": (1024, 1024), "portrait": (768, 1344), "landscape": (1344, 768)}
NEGATIVE = "worst quality, bad anatomy, watermark, jpeg artifact"
TEXT_SAMPLING = dict(steps=25, cfg=3.0, sampler_name="er_sde", scheduler="beta")
EDIT_SAMPLING = dict(steps=30, cfg=4.0, sampler_name="euler", scheduler="normal")
HTTP = build_opener(ProxyHandler({}))
_process = None
_url = ""


def stop():
    global _process
    if _process is not None:
        _process.terminate()
        _process.wait()
        _process = None


atexit.register(stop)


def request(path, data=None, content_type="application/json"):
    body = json.dumps(data).encode() if isinstance(data, dict) else data
    headers = {"Content-Type": content_type} if body is not None else {}
    try:
        with HTTP.open(Request(_url + path, data=body, headers=headers), timeout=30) as response:
            return json.load(response)
    except HTTPError as error:
        details = error.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"图像引擎拒绝了请求：{details[:1400]}") from None


def start(report):
    global _process, _url
    if _process is not None and _process.poll() is None:
        return
    python = RUNTIME / "python/python.exe"
    core = RUNTIME / "core"
    if not python.is_file():
        raise FileNotFoundError("找不到内置图像引擎。请保留 Studio 旁的 Image Runtime 文件夹。")
    for name in MODELS:
        if not (MODEL_DIR / name).is_file():
            raise FileNotFoundError(f"找不到 MOSS-Image 权重：{MODEL_DIR / name}")
    with socket.socket() as port_socket:
        port_socket.bind(("127.0.0.1", 0))
        port = port_socket.getsockname()[1]
    _url = f"http://127.0.0.1:{port}"
    report("正在启动 MOSS-Image…")
    with (RUNTIME / "engine.log").open("w", encoding="utf-8") as log:
        flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        environment = {**os.environ, "PYTHONUTF8": "1", "HF_HUB_OFFLINE": "1"}
        _process = subprocess.Popen(
            [str(python), "-s", "-B", str(core / "main.py"), "--listen", "127.0.0.1",
             "--port", str(port), "--base-directory", str(RUNTIME),
             "--output-directory", str(RUNTIME / "temp"),
             "--extra-model-paths-config", str(MODEL_PATHS_CONFIG), "--offline", "--disable-assets",
             "--disable-auto-launch", "--disable-all-custom-nodes"],
            cwd=core, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            creationflags=flags, env=environment,
        )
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


def workflow(mode, prompt, width, height, seed, sources=(), *, negative_prompt=None, steps=None, slg=True):
    graph = {}

    def node(kind, **inputs):
        key = str(len(graph) + 1)
        graph[key] = {"class_type": kind, "inputs": inputs}
        return [key, 0]

    model, encoder, decoder, adapter = (Path(name).name for name in MODELS)
    unet = node("UNETLoader", unet_name=model, weight_dtype="default")
    clip = node("CLIPLoader", clip_name=encoder, type="moss_image", device="default")
    vae = node("VAELoader", vae_name=decoder)
    latent = node("EmptyFlux2LatentImage", width=width, height=height, batch_size=1)
    editing = mode == "edit"
    sampling = (EDIT_SAMPLING if editing else TEXT_SAMPLING).copy()
    if steps is not None:
        sampling["steps"] = steps
    if negative_prompt is None:
        negative_prompt = f"nsfw, {NEGATIVE}" if editing else NEGATIVE
    if editing:
        unet = node("LoraLoaderModelOnly", model=unet, lora_name=adapter, strength_model=1.0)
        edit = {"clip": clip, "vae": vae, "edit_format": "Moss-Image-Edit", "image_strength": 1.0}
        for index, source in enumerate(sources):
            image = node("LoadImage", image=source)
            edit[f"images.image_{index}"] = node(
                "ImageScaleToTotalPixels", image=image, upscale_method="lanczos",
                megapixels=1.0, resolution_steps=16)
        positive = node("TextEncodeMOSSImageEdit", prompt=prompt, **edit)
        negative = node("TextEncodeMOSSImageEdit", prompt=negative_prompt, **edit)
    else:
        positive = node("CLIPTextEncode", clip=clip, text=prompt)
        negative = node("CLIPTextEncode", clip=clip, text=negative_prompt)
    if slg:
        unet = node("SkipLayerGuidanceDiTSimple", model=unet, double_layers="", single_layers="22",
                    start_percent=0.0, end_percent=1.0 if editing else 0.5)
    samples = node("KSampler", model=unet, positive=positive, negative=negative, latent_image=latent,
                   seed=seed, denoise=1.0, **sampling)
    preview = node("SaveImage", images=node("VAEDecode", samples=samples, vae=vae),
                   filename_prefix=f"acme-{uuid4().hex}")
    return graph, preview[0]


def upload(payload):
    if payload.startswith(b"\x89PNG\r\n\x1a\n"):
        ext, kind = "png", "image/png"
    elif payload.startswith(b"\xff\xd8\xff"):
        ext, kind = "jpg", "image/jpeg"
    elif payload.startswith(b"RIFF") and payload[8:12] == b"WEBP":
        ext, kind = "webp", "image/webp"
    else:
        raise ValueError("参考图只支持 PNG、JPEG 或 WebP。")
    boundary = uuid4().hex
    filename = f"acme-{uuid4().hex}.{ext}"
    content = (f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="{filename}"\r\n'
               f"Content-Type: {kind}\r\n\r\n").encode() + payload + f"\r\n--{boundary}--\r\n".encode()
    return request("/upload/image", content, f"multipart/form-data; boundary={boundary}")["name"]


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
            **settings, "clip": ["1", 0], "prompt": prompt, "system_prompt": system}},
        "3": {"class_type": "PreviewAny", "inputs": {"source": ["2", 0]}},
    }
    result = run_workflow(graph, "3", report, "正在增强提示词…")
    enhanced = result["text"][0].strip()
    if not enhanced or enhanced == "None":
        raise RuntimeError("提示词增强没有返回文本，请重试。")
    return enhanced


def generate(data, report):
    mode = data["mode"]
    prompt = data["prompt"].strip()
    if mode not in ("text", "layout", "edit") or not prompt:
        raise ValueError("请填写图像描述或编辑指令。")
    if "width" in data or "height" in data:
        width, height = data.get("width"), data.get("height")
    else:
        width, height = SIZES[data.get("ratio", "square")]
    if any(type(size) is not int or not 16 <= size <= 16384 or size % 16 for size in (width, height)):
        raise ValueError("宽和高须为 16–16384 像素之间的 16 的倍数。")
    if not MIN_AREA <= width * height <= MAX_AREA:
        raise ValueError("图像总像素量须在 0.25–2 M 内。")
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
    references = []
    if mode == "edit":
        references = data.get("references")
        if references is None:
            references = [{"data": data["source"]}] if data.get("source") else []
        if not 1 <= len(references) <= 4:
            raise ValueError("请选择 1 至 4 张参考图。")
    start(report)
    sources = []
    try:
        for image in references:
            payload = Path(image["path"]).read_bytes() if "path" in image else b64decode(image["data"], validate=True)
            sources.append(upload(payload))
        negative = data.get("negative_prompt")
        if negative is None:
            negative = f"nsfw, {NEGATIVE}" if mode == "edit" else NEGATIVE
        prompts = {"positive": data["prompt"], "negative": negative, "mode": mode}
        if mode in ("text", "layout") and data.get("enhance"):
            prompt = enhance_prompt(prompt, report)
        if layout is not None:
            layout["summary"]["caption"] = prompt
            prompt = json.dumps(layout, ensure_ascii=False)
        graph, preview = workflow(mode, prompt, width, height, seed, sources,
                                  negative_prompt=negative, steps=steps,
                                  slg=data.get("slg", True))
        result = run_workflow(graph, preview, report, "正在加载权重或生成图像…")
        rendered = RUNTIME / "temp" / result["images"][0]["filename"]
        out.parent.mkdir(parents=True, exist_ok=True)
        rendered.rename(out)
        return {"path": str(out), "width": width, "height": height, "seed": seed, "prompts": prompts}
    finally:
        for source in sources:
            (RUNTIME / "input" / source).unlink(missing_ok=True)
