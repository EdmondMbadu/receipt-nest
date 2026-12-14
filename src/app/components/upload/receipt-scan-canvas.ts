import { findReceiptCorners, renderReceiptScan } from '../../../../functions/src/receipt-scan-core';

export function detectCameraFrame({ width, height, data }: ImageData) {
  const pixels = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    pixels[j++] = data[i];
    pixels[j++] = data[i + 1];
    pixels[j++] = data[i + 2];
  }
  return findReceiptCorners({ width, height, data: pixels });
}

// The worker and the compatibility path use identical preview settings. Only
// the server renders the archival scan at the full resolution of the upload.
export function paintScan(
  canvas: OffscreenCanvas | HTMLCanvasElement,
  source: ImageBitmap | HTMLImageElement,
  width: number, height: number
): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true }) as
    CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return false;
  const read = (limit: number) => {
    const scale = Math.min(1, limit / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    ctx.fillStyle = 'white';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return ctx.getImageData(0, 0, canvas.width, canvas.height);
  };
  const thumbnail = read(768);
  const corners = detectCameraFrame(thumbnail);
  if (!corners) return false;
  const original = read(1536);
  const gray = new Uint8Array(original.width * original.height);
  for (let i = 0; i < gray.length; i++) {
    const k = i * 4, data = original.data;
    gray[i] = Math.round(.299 * data[k] + .587 * data[k + 1] + .114 * data[k + 2]);
  }
  // The thumbnail is only used to scale corner coordinates during rendering.
  const page = renderReceiptScan(
    { width: original.width, height: original.height, data: gray }, thumbnail, corners
  );
  if (!page) return false;
  canvas.width = page.width;
  canvas.height = page.height;
  const out = ctx.createImageData(page.width, page.height);
  for (let i = 0; i < page.data.length; i++) {
    const k = i * 4;
    out.data[k] = out.data[k + 1] = out.data[k + 2] = page.data[i];
    out.data[k + 3] = 255;
  }
  ctx.putImageData(out, 0, 0);
  return true;
}
