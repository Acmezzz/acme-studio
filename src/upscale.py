"""Offline Kandinsky super-resolution and optional solid-color keying."""

from base64 import b64decode
from contextlib import redirect_stdout
from io import BytesIO
import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image, ImageOps

MODEL = Path(__file__).resolve().parents[2] / "Models/Kandinsky-ImageSR-2.0"


def open_source(data):
    source = data.get("source_path") or BytesIO(b64decode(data["source"], validate=True))
    with Image.open(source, formats=("PNG", "JPEG", "WEBP")) as image:
        return ImageOps.exif_transpose(image).convert("RGBA")


def background_color(image):
    # The edge median is stable against individual noisy corners or a prop crossing one edge.
    rgb = np.asarray(image.convert("RGB"))
    edges = np.concatenate((rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]))
    return np.rint(np.median(edges, axis=0)).astype(np.float32)


def key_background(image, background, tolerance):
    rgba = np.asarray(image.convert("RGBA")).copy()
    for start in range(0, image.height, 128):
        band = rgba[start:start + 128]
        rgb = band[:, :, :3].astype(np.float32)
        distance = np.max(np.abs(rgb - background), axis=2)
        alpha = np.clip((distance - tolerance) / 36, 0, 1)
        # Remove the sampled matte from partly transparent pixels to avoid a colored fringe.
        foreground = (rgb - (1 - alpha[..., None]) * background) / np.maximum(alpha[..., None], 1 / 255)
        band[:, :, :3] = np.where(alpha[..., None] > 0, np.clip(foreground, 0, 255), 0).round()
        band[:, :, 3] = (band[:, :, 3] * alpha).round()
    return Image.fromarray(rgba)


def upscale(data, report):
    factor = data.get("scale", 4)
    creativity = data.get("creativity", 4)
    tolerance = data.get("tolerance", 24)
    if factor not in (2, 4) or type(factor) is not int:
        raise ValueError("放大倍率必须是 2× 或 4×。")
    if type(creativity) is not int or not 0 <= creativity <= 8:
        raise ValueError("细节重绘必须是 0–8 的整数。")
    if type(tolerance) is not int or not 0 <= tolerance <= 100:
        raise ValueError("背景容差必须是 0–100 的整数。")
    image = open_source(data)
    size = (image.width * factor, image.height * factor)
    if max(size) > 8192 or size[0] * size[1] > 32 * 1024**2:
        raise ValueError("放大后的长边最多 8192 像素，图像最多 32 M 像素。请裁小原图或使用 2×。")
    if not (MODEL / "model_index.json").is_file():
        raise FileNotFoundError(f"找不到 Kandinsky 放大模型：{MODEL}")

    alpha = image.getchannel("A")
    has_alpha = alpha.getextrema()[0] < 255
    remove_background = data.get("remove_background", False) and not has_alpha
    color = background_color(image) if remove_background else None
    rgb = image.convert("RGB")
    if has_alpha:
        from scipy.ndimage import distance_transform_edt

        # Extend visible RGB beyond the alpha edge so inference sees no artificial white matte.
        mask = np.asarray(alpha) == 0
        if mask.all():
            raise ValueError("原图完全透明。")
        if mask.any():
            nearest = distance_transform_edt(mask, return_distances=False, return_indices=True)
            rgb = Image.fromarray(np.asarray(rgb)[nearest[0], nearest[1]])

    report("正在加载 Kandinsky ImageSR 2.0…")
    import torch
    from kandinsky_image_sr import KandinskyImageSRPipeline

    if not torch.cuda.is_available() or not torch.cuda.is_bf16_supported():
        raise RuntimeError("Kandinsky 放大需要支持 BF16 的 CUDA 显卡。")
    pipe = KandinskyImageSRPipeline.from_pretrained(str(MODEL), dtype=torch.bfloat16, local_files_only=True)
    pipe.set_progress_bar_config(disable=True)
    pipe.to("cuda")
    report(f"正在放大 {factor}× · {size[0]} × {size[1]}…")
    result = pipe(rgb, upscale_factor=factor, creativity=creativity).images[0]
    if has_alpha:
        result.putalpha(alpha.resize(size, Image.Resampling.LANCZOS))
    elif remove_background:
        report("正在去除纯色背景…")
        result = key_background(result, color, tolerance)
    report("正在保存 PNG…")
    with Path(data["out"]).open("xb") as out:
        result.save(out, format="PNG")
    return {"width": result.width, "height": result.height, "upscale": factor,
            "creativity": creativity, "background_removed": bool(remove_background)}


if __name__ == "__main__":
    try:
        data = json.loads(sys.stdin.readline())
        wire = sys.stdout

        def report(message):
            print(json.dumps({"progress": message}), file=wire, flush=True)

        with redirect_stdout(sys.stderr):
            result = upscale(data, report)
        print(json.dumps({"ok": True, **result}), flush=True)
    except ImportError as error:
        print(json.dumps({"ok": False, "error": f"无法导入 Kandinsky 推理依赖，请安装 src/requirements-upscale.txt。{error}"}), flush=True)
    except Exception as error:
        print(json.dumps({"ok": False, "error": str(error)}), flush=True)
