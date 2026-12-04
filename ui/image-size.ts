export const alignment = 16;
export const maxSide = 16384;
export const megapixel = 1024 ** 2;
export const minArea = megapixel / 4;
export const maxArea = megapixel * 2;

export function lockedSizes(parts: number[], axis: number) {
  const sizes: [number, number][] = [];
  const step = alignment * parts[axis];
  for (let side = step; side <= maxSide; side += step) {
    const other = side / parts[axis] * parts[1 - axis];
    if (other > maxSide || side * other > maxArea) break;
    if (side * other >= minArea) sizes.push(axis === 0 ? [side, other] : [other, side]);
  }
  return sizes;
}
