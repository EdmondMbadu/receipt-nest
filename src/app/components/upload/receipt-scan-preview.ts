import { paintScan } from './receipt-scan-canvas';
export { detectCameraFrame } from './receipt-scan-canvas';

async function scanInWorker(file: Blob, signal?: AbortSignal) {
  const worker = new Worker(new URL('./receipt-scan.worker', import.meta.url), { type: 'module' });
  let abort: () => void = () => {};
  try {
    return await new Promise<Blob | null | 'fallback'>(resolve => {
      abort = () => resolve(null);
      signal?.addEventListener('abort', abort, { once: true });
      worker.onmessage = event => resolve(event.data);
      worker.onerror = event => { event.preventDefault(); resolve('fallback'); };
      worker.onmessageerror = () => resolve('fallback');
      worker.postMessage(file);
    });
  } finally {
    signal?.removeEventListener('abort', abort);
    worker.terminate();
  }
}

export async function scanPreview(file: Blob, signal?: AbortSignal): Promise<Blob | null> {
  if (signal?.aborted) return null;
  if (typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined' &&
      typeof createImageBitmap !== 'undefined') {
    try {
      const result = await scanInWorker(file, signal);
      if (result !== 'fallback') return result;
    } catch {
      // Worker construction can be blocked by the browser.
    }
  }
  if (signal?.aborted) return null;
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    if (signal?.aborted || !paintScan(canvas, image, image.naturalWidth, image.naturalHeight)) return null;
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .92));
  } finally {
    URL.revokeObjectURL(url);
  }
}
