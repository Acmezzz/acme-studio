"""Run Pixel4x and optionally restore the original dimensions with nearest-neighbor scaling."""

from base64 import b64decode
from io import BytesIO
from pathlib import Path

import numpy as np
from PIL import Image, ImageOps
import torch
import torch.nn.functional as F

from pixel4x.model import LEGACY_MODEL_OPTIONS, MODEL_KINDS, SCALE, JointModel, padding


CHECKPOINT = Path(__file__).resolve().parents[2] / "Models/pixel4x.pt"
_model = None


def is_loaded():
    return _model is not None and next(_model.parameters()).is_cuda


def release_gpu():
    if _model is not None and next(_model.parameters()).is_cuda:
        _model.cpu()
        torch.cuda.empty_cache()


def load_model(checkpoint=CHECKPOINT):
    if not checkpoint.is_file():
        raise FileNotFoundError(f"找不到 Pixel4x 权重：{checkpoint}")
    saved = torch.load(checkpoint, map_location="cpu", weights_only=True)
    activation = next((name for name, version in MODEL_KINDS.items() if version == saved.get("kind")), None)
    options = LEGACY_MODEL_OPTIONS | saved.get("model_options", {})
    if activation is None or saved.get("scale") != SCALE or options.pop("variant", "baseline") != "baseline":
        raise ValueError("当前权重与 Pixel4x 模型不匹配。")
    model = JointModel(activation=activation, **options).eval()
    model.load_state_dict(saved["model"], strict=True)
    return model


def correct_clarity(rgb):
    rgb = rgb.float().clamp(0, 1)
    luma = (rgb * rgb.new_tensor([0.2126, 0.7152, 0.0722])[None, :, None, None]).sum(1, keepdim=True)
    nearby = F.pad(luma, (1,)*4, mode="replicate")
    gaussian = luma.new_tensor([[1, 2, 1], [2, 4, 2], [1, 2, 1]])[None, None]/16
    detail = luma - F.conv2d(nearby, gaussian)
    dx = (nearby[..., 1:-1, 2:] - nearby[..., 1:-1, :-2])/2
    dy = (nearby[..., 2:, 1:-1] - nearby[..., :-2, 1:-1])/2
    moments = torch.cat((dx.square(), dy.square(), dx*dy), dim=1)
    xx, yy, xy = F.avg_pool2d(F.pad(moments, (1,)*4, mode="replicate"), 3, stride=1).split(1, dim=1)
    energy = xx + yy
    coherence = torch.hypot(xx - yy, 2*xy)/(energy + 1e-8)
    strength = energy.sqrt()
    delta = (0.8*detail*coherence*strength/(strength + 0.025)).clamp(-8/255, 8/255)
    return rgb + delta.clamp(-rgb.amin(dim=1, keepdim=True), 1-rgb.amax(dim=1, keepdim=True))


@torch.inference_mode()
def generate(data, report):
    global _model
    source = data.get("source_path")
    if not source:
        source = BytesIO(b64decode(data["source"], validate=True))
    with Image.open(source, formats=["PNG", "JPEG", "WEBP"]) as image:
        image = ImageOps.exif_transpose(image)
        if "A" in image.getbands() or "transparency" in image.info:
            rgba = image.convert("RGBA")
            image = Image.alpha_composite(Image.new("RGBA", rgba.size, "white"), rgba)
        pixels = np.array(image.convert("RGB"))

    if _model is None:
        report("正在加载 Pixel4x 权重…")
        _model = load_model().to(memory_format=torch.channels_last)
    report("正在运行 Pixel4x 降采样…")
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = _model.to(device)
    rgb = torch.from_numpy(pixels).to(device).permute(2, 0, 1)[None].float()/255
    amp = device == "cuda" and torch.cuda.is_bf16_supported()
    with torch.autocast(device, dtype=torch.bfloat16, enabled=amp):
        small = model(rgb).movedim(-1, 1)
    if data.get("clarity", True):
        small = correct_clarity(small)
    result = Image.fromarray(small[0].movedim(0, -1).float().clamp(0, 1).mul(255).round().byte().cpu().numpy())
    if data.get("restore_size", True):
        height, width = pixels.shape[:2]
        left, _, top, _ = padding(height, width)
        result = result.resize((result.width * SCALE, result.height * SCALE), Image.Resampling.NEAREST)
        result = result.crop((left, top, left + width, top + height))
    out = Path(data["out"])
    with out.open("xb") as file:
        result.save(file, format="PNG")
    return {"width": result.width, "height": result.height, "pixelated": True}
