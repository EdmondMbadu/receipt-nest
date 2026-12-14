import { paintScan } from './receipt-scan-canvas';

self.onmessage = async ({ data }: MessageEvent<Blob>) => {
  let source: ImageBitmap | undefined;
  try {
    source = await createImageBitmap(data, { imageOrientation: 'from-image' });
    const canvas = new OffscreenCanvas(1, 1);
    const found = paintScan(canvas, source, source.width, source.height);
    self.postMessage(found ? await canvas.convertToBlob({ type: 'image/jpeg', quality: .92 }) : null);
  } catch {
    self.postMessage('fallback');
  } finally {
    source?.close();
  }
};
