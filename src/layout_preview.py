"""Draw the actual MOSS-Image layout coordinates over a reference on the CPU."""

from base64 import b64encode
from io import BytesIO

from PIL import Image, ImageDraw, ImageFont, ImageOps

from image_engine import image_size, layout_prompt


COLORS = ("#ffbb77", "#86dcff", "#bded88", "#ff9cb3", "#dbbcff", "#84eed3")


def preview_layout(data):
    with Image.open(data["path"]) as source:
        reference = ImageOps.exif_transpose(source).convert("RGB")
    source_width, source_height = reference.size
    generation = data.get("generation")
    result = {"reference_width": source_width, "reference_height": source_height}
    if generation is None:
        reference.thumbnail((1280, 1280), Image.Resampling.LANCZOS)
        preview = reference
    else:
        width, height = image_size(generation)
        layout = layout_prompt(generation["prompt"], generation.get("boxes", []), width, height)
        scale = min(1, 1280 / max(width, height))
        preview = reference.resize((max(1, round(width * scale)), max(1, round(height * scale))),
                                   Image.Resampling.LANCZOS)
        draw = ImageDraw.Draw(preview)
        font = ImageFont.load_default(size=16)
        badges = []
        for index, item in enumerate(layout["items"]):
            top, left, bottom, right = item["bbox"]
            x = min(preview.width - 1, (left + width // 2) * preview.width // width)
            y = min(preview.height - 1, (top + height // 2) * preview.height // height)
            x_end = min(preview.width - 1, ((right + width // 2) * preview.width - 1) // width)
            y_end = min(preview.height - 1, ((bottom + height // 2) * preview.height - 1) // height)
            color = COLORS[index % len(COLORS)]
            draw.rectangle((x, y, x_end, y_end), outline=color, width=2)
            badges.append((str(index + 1), x, y, color))
        for label, x, y, color in badges:
            badge_width = int(draw.textlength(label, font=font)) + 10
            x, y = max(0, min(x, preview.width - badge_width)), max(0, min(y, preview.height - 22))
            draw.rectangle((x, y, x + badge_width - 1, y + 21), fill=color)
            draw.text((x + 5, y + 1), label, fill="#111820", font=font)
        result["generation"] = generation
        if abs((width / height) / (source_width / source_height) - 1) > 0.03:
            result["warning"] = "The preview stretches the reference to match the output aspect ratio."

    encoded = BytesIO()
    preview.save(encoded, format="PNG")
    return result | {"png_base64": b64encode(encoded.getvalue()).decode("ascii")}
