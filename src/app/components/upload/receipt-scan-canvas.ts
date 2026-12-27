import {
  findReceipt, findReceiptCorners, renderReceiptScan, type ReceiptOutline
} from '../../../../functions/src/receipt-scan-core';

function toPhoto({ width, height, data }: ImageData) {
  const pixels = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    pixels[j++] = data[i];
    pixels[j++] = data[i + 1];
    pixels[j++] = data[i + 2];
  }
  return { width, height, data: pixels };
}

export function detectCameraFrame(frame: ImageData) {
  return findReceiptCorners(toPhoto(frame));
}

/** The part of the photo that holds the receipt, with room for sides that bow outward. */
function surround({ corners, bends }: ReceiptOutline, width: number, height: number) {
  const spare = 4 + Math.max(...bends.flat().map(p => Math.max(Math.abs(p.x), Math.abs(p.y))));
  const xs = corners.map(p => p.x), ys = corners.map(p => p.y);
  const x = Math.max(0, Math.floor(Math.min(...xs) - spare)), y = Math.max(0, Math.floor(Math.min(...ys) - spare));
  return {
    x, y,
    width: Math.min(width, Math.ceil(Math.max(...xs) + spare)) - x,
    height: Math.min(height, Math.ceil(Math.max(...ys) + spare)) - y
  };
}

// The worker and the compatibility path use identical preview settings. Only
// the server renders the archival scan at the full resolution of the upload.
const PREVIEW_WIDTH = 960;
const PREVIEW_PIXELS = 2_800_000;

export function paintScan(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  source: ImageBitmap | HTMLImageElement,
  width: number, height: number
): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
    CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return false;
  const read = (x: number, y: number, w: number, h: number, scale: number) => {
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, x, y, w, h, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  };
  const thumbnail = read(0, 0, width, height, Math.min(1, 768 / Math.max(width, height)));
  const outline = findReceipt(toPhoto(thumbnail));
  if (!outline) return false;

  // Read only the receipt from the photo. A narrow receipt then keeps far more
  // of its print than a reduced copy of the whole picture would.
  const area = surround(outline, thumbnail.width, thumbnail.height);
  const kx = width / thumbnail.width, ky = height / thumbnail.height;
  const w = area.width * kx, h = area.height * ky;
  const detail = read(area.x * kx, area.y * ky, w, h, Math.min(1, Math.sqrt(PREVIEW_PIXELS / (w * h))));
  const gray = new Uint8Array(detail.width * detail.height);
  for (let i = 0; i < gray.length; i++) {
    const k = i * 4, data = detail.data;
    gray[i] = Math.round(.299 * data[k] + .587 * data[k + 1] + .114 * data[k + 2]);
  }
  const page = renderReceiptScan(
    { width: detail.width, height: detail.height, data: gray }, area,
    { ...outline, corners: outline.corners.map(p => ({ x: p.x - area.x, y: p.y - area.y })) },
    PREVIEW_WIDTH
  );
  if (!page) return false;
  canvas.width = page.width;
  canvas.height = page.height;
  const out = ctx.createImageData(page.width, page.height);
  const pixels = new Uint32Array(out.data.buffer);
  for (let i = 0; i < page.data.length; i++) pixels[i] = 0xff000000 | page.data[i] * 0x010101;
  ctx.putImageData(out, 0, 0);
  return true;
}
