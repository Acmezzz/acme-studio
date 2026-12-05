export type Crop = { left: number; top: number; right: number; bottom: number };
export type LoopAxis = '' | 'x' | 'y';

export function prepareAsset(source: HTMLImageElement, crop: Crop, trim: boolean, axis: LoopAxis, overlap: number) {
  const width = source.naturalWidth - crop.left - crop.right;
  const height = source.naturalHeight - crop.top - crop.bottom;
  if (width <= 0 || height <= 0) throw new Error('裁切范围必须留下至少 1 × 1 像素。');
  const image = document.createElement('canvas');
  image.width = width;
  image.height = height;
  const ctx = image.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(source, crop.left, crop.top, width, height, 0, 0, width, height);
  if (trim) {
    const { data } = ctx.getImageData(0, 0, width, height);
    let left = width, top = height, right = -1, bottom = -1;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!data[(y * width + x) * 4 + 3]) continue;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
    if (right < 0) throw new Error('裁切范围内没有可见像素。');
    if (left || top || right + 1 < width || bottom + 1 < height) {
      const trimmed = ctx.getImageData(left, top, right - left + 1, bottom - top + 1);
      image.width = trimmed.width;
      image.height = trimmed.height;
      ctx.putImageData(trimmed, 0, 0);
    }
  }
  if (axis) blendEdges(image, ctx, axis, overlap);
  return image;
}

function blendEdges(image: HTMLCanvasElement, ctx: CanvasRenderingContext2D, axis: Exclude<LoopAxis, ''>, requested: number) {
  const { width, height } = image;
  const horizontal = axis === 'x';
  const length = horizontal ? width : height;
  if (length < 2) throw new Error('循环方向至少需要 2 像素。');
  const overlap = Math.min(Math.floor(length / 2), Math.max(1, requested));
  const pixels = ctx.getImageData(0, 0, width, height);
  const data = pixels.data;
  const pixel = (line: number, along: number) => (horizontal ? line * width + along : along * width + line) * 4;
  for (let line = 0; line < (horizontal ? height : width); line++) {
    for (let offset = 0; offset < overlap; offset++) {
      const a = pixel(line, offset);
      const b = pixel(line, length - 1 - offset);
      const t = offset / overlap;
      const mix = 0.5 * (1 - t * t * (3 - 2 * t));
      const alphaA = data[a + 3], alphaB = data[b + 3];
      const outA = alphaA * (1 - mix) + alphaB * mix;
      const outB = alphaB * (1 - mix) + alphaA * mix;
      for (let channel = 0; channel < 3; channel++) {
        const va = data[a + channel] * alphaA, vb = data[b + channel] * alphaB;
        data[a + channel] = outA ? (va * (1 - mix) + vb * mix) / outA : 0;
        data[b + channel] = outB ? (vb * (1 - mix) + va * mix) / outB : 0;
      }
      data[a + 3] = outA;
      data[b + 3] = outB;
    }
  }
  ctx.putImageData(pixels, 0, 0);
}

export function previewAsset(output: HTMLCanvasElement, image: HTMLCanvasElement, axis: LoopAxis, anchor: boolean) {
  const columns = axis === 'x' ? 2 : 1;
  const rows = axis === 'y' ? 2 : 1;
  const scale = Math.min(1, 460 / (image.width * columns), 320 / (image.height * rows));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  output.width = width * columns;
  output.height = height * rows;
  const ctx = output.getContext('2d')!;
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) ctx.drawImage(image, x * width, y * height, width, height);
  }
  ctx.strokeStyle = '#4de1cf';
  if (axis === 'x') ctx.fillStyle = '#4de1cf', ctx.fillRect(width, 0, 1, output.height);
  if (axis === 'y') ctx.fillStyle = '#4de1cf', ctx.fillRect(0, height, output.width, 1);
  if (!axis && anchor) {
    ctx.beginPath();
    ctx.moveTo(output.width / 2 - 8, output.height - 1);
    ctx.lineTo(output.width / 2 + 8, output.height - 1);
    ctx.stroke();
  }
}


export function gridCrops(source: HTMLImageElement, crop: Crop, columns: number, rows: number) {
  const width = source.naturalWidth - crop.left - crop.right;
  const height = source.naturalHeight - crop.top - crop.bottom;
  if (width < columns || height < rows) throw new Error('裁切范围小于素材网格。');
  const cells: Crop[] = [];
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < columns; x++) {
      cells.push({
        left: crop.left + Math.floor(x * width / columns),
        right: crop.right + width - Math.floor((x + 1) * width / columns),
        top: crop.top + Math.floor(y * height / rows),
        bottom: crop.bottom + height - Math.floor((y + 1) * height / rows),
      });
    }
  }
  return cells;
}

export function drawGrid(output: HTMLCanvasElement, columns: number, rows: number) {
  const ctx = output.getContext('2d')!;
  ctx.strokeStyle = '#4de1cf';
  ctx.beginPath();
  for (let x = 1; x < columns; x++) {
    ctx.moveTo(x * output.width / columns, 0);
    ctx.lineTo(x * output.width / columns, output.height);
  }
  for (let y = 1; y < rows; y++) {
    ctx.moveTo(0, y * output.height / rows);
    ctx.lineTo(output.width, y * output.height / rows);
  }
  ctx.stroke();
}
