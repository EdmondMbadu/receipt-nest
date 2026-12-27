import { Injectable, effect, inject, signal, untracked } from '@angular/core';

import { Receipt, receiptPreviewPath, receiptScanPath } from '../models/receipt.model';
import { readLocal, writeLocal } from '../utils/local-store';
import { TaskQueue } from '../utils/task-queue';
import { AuthService } from './auth.service';
import { PdfThumbnailService } from './pdf-thumbnail.service';
import { ReceiptService } from './receipt.service';

export interface ReceiptThumb { state: 'loading' | 'ready' | 'unavailable'; url: string | null; }

// Sharp on a three-column phone grid, and about 200 times lighter than a photo.
const THUMB_WIDTH = 360;
const THUMB_MAX_RATIO = 1.5;

/**
 * Small previews for lists and grids. Each receipt is downloaded at most once
 * per device, a few at a time, and only when its tile is close to the screen.
 */
@Injectable({ providedIn: 'root' })
export class ReceiptMediaService {
  private readonly auth = inject(AuthService);
  private readonly receipts = inject(ReceiptService);
  private readonly pdfs = inject(PdfThumbnailService);
  private readonly downloads = new TaskQueue(3);
  private readonly thumbs = new Map<string, ReturnType<typeof signal<ReceiptThumb>>>();
  private owner: string | null = null;

  private readonly accountChanged = effect(() => {
    const uid = this.auth.user()?.id ?? null;
    untracked(() => {
      if (this.owner && this.owner !== uid) this.release();
      this.owner = uid;
    });
  });

  /** The preview state for a receipt. Reading it never starts a download. */
  thumb(receipt: Receipt) {
    const path = receiptPreviewPath(receipt) ?? '';
    let state = this.thumbs.get(path);
    if (!state) this.thumbs.set(path, state = signal<ReceiptThumb>({ state: 'loading', url: null }));
    return state.asReadonly();
  }

  private readonly started = new Set<string>();

  /**
   * Called when a tile approaches the screen. Repeated calls do nothing. A tile
   * that has scrolled away before its turn gives up its place in the queue.
   */
  load(receipt: Receipt, wanted: () => boolean = () => true): void {
    const uid = this.auth.user()?.id;
    const path = receiptPreviewPath(receipt);
    if (!uid || !path || this.started.has(path)) return;
    this.started.add(path);
    this.thumb(receipt);
    const state = this.thumbs.get(path)!;
    void this.create(uid, path, receipt, wanted).then(blob => {
      if (this.thumbs.get(path) !== state) return;
      if (blob === undefined) {
        this.started.delete(path);
        return;
      }
      state.set(blob ? { state: 'ready', url: URL.createObjectURL(blob) } : { state: 'unavailable', url: null });
    });
  }

  /** Resolves to null when there is no preview, or undefined when it was not needed after all. */
  private async create(
    uid: string, path: string, receipt: Receipt, wanted: () => boolean
  ): Promise<Blob | null | undefined> {
    const key = `${uid}|${path}|${THUMB_WIDTH}`;
    const saved = await readLocal<Blob>('thumbs', key);
    if (saved instanceof Blob && saved.size) return saved;
    try {
      const blob = await this.downloads.run(async () => {
        if (this.auth.user()?.id !== uid || !wanted()) return undefined;
        const url = await this.receipts.getReceiptPreviewUrl(receipt);
        if (receipt.file.mimeType === 'application/pdf' || /\.pdf$/i.test(receipt.file.originalName ?? '')) {
          return (await fetch(await this.pdfs.generateThumbnail(url, .8))).blob();
        }
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Preview unavailable (${response.status})`);
        return shrink(await response.blob(), !!receiptScanPath(receipt));
      });
      if (blob && this.auth.user()?.id === uid) void writeLocal('thumbs', key, blob);
      return blob;
    } catch {
      // A missing or unreadable file shows its icon. It is not requested again
      // until the next visit, and one bad file never holds up the others.
      return null;
    }
  }

  private release(): void {
    for (const state of this.thumbs.values()) {
      const url = state().url;
      if (url) URL.revokeObjectURL(url);
    }
    this.thumbs.clear();
    this.started.clear();
  }
}

/** Decode straight to the size on screen so a 12-megapixel photo never sits in memory. */
async function shrink(photo: Blob, fromTop: boolean): Promise<Blob | null> {
  const full = await createImageBitmap(photo, { imageOrientation: 'from-image' });
  try {
    const sourceHeight = Math.min(full.height, Math.round(full.width * THUMB_MAX_RATIO));
    const top = fromTop ? 0 : Math.round((full.height - sourceHeight) / 2);
    const width = Math.min(THUMB_WIDTH, full.width);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.max(1, Math.round(sourceHeight * width / full.width));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.fillStyle = 'white';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingQuality = 'high';
    context.drawImage(full, 0, top, full.width, sourceHeight, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', .8));
  } finally {
    full.close();
  }
}
