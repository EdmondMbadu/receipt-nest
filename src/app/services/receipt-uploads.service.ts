import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { Receipt } from '../models/receipt.model';
import { TaskQueue } from '../utils/task-queue';
import { AppConfigService } from './app-config.service';
import { AuthService } from './auth.service';
import { ReceiptService } from './receipt.service';

interface UploadItem {
  key: number;
  file: File;
  scan: boolean;
  state: 'sending' | 'saved' | 'failed';
  progress: number;
  error?: string;
  /** The free plan is full, so trying the same file again cannot help. */
  limit?: boolean;
  receipt?: Receipt;
}

export interface UploadActivity {
  kind: 'sending' | 'reading' | 'ready' | 'review' | 'failed' | 'limit';
  title: string;
  detail: string;
  progress: number | null;
  receiptId: string | null;
}

const READY_MS = 9_000;
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

/**
 * Owns uploads that continue after the sheet closes. They belong to the app
 * rather than a page, so moving between tabs never interrupts one.
 */
@Injectable({ providedIn: 'root' })
export class ReceiptUploadsService {
  private readonly receipts = inject(ReceiptService);
  private readonly appConfig = inject(AppConfigService);
  private readonly auth = inject(AuthService);
  // One at a time: a phone finishes the first sooner, and the plan limit stays exact.
  private readonly queue = new TaskQueue(1);
  private readonly items = signal<UploadItem[]>([]);
  private nextKey = 1;
  private owner: string | null = null;
  private readyTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly accountChanged = effect(() => {
    const uid = this.auth.user()?.id ?? null;
    untracked(() => {
      if (this.owner && this.owner !== uid) this.items.set([]);
      this.owner = uid;
    });
  });

  /** What the bar above the tabs says, or null when there is nothing to report. */
  readonly activity = computed<UploadActivity | null>(() => {
    const items = this.items();
    const failed = items.find(item => item.state === 'failed');
    if (failed) {
      return {
        kind: failed.limit ? 'limit' : 'failed', title: failed.limit ? 'Your free plan is full' : 'Receipt not uploaded',
        detail: failed.error ?? '', progress: null, receiptId: null
      };
    }
    const sending = items.filter(item => item.state === 'sending');
    if (sending.length) {
      const sent = sending.reduce((sum, item) => sum + item.progress * item.file.size, 0);
      const size = sending.reduce((sum, item) => sum + item.file.size, 0);
      const progress = Math.min(100, Math.floor(sent / Math.max(1, size)));
      return {
        kind: 'sending', title: progress >= 100 ? 'Saving receipt…' : sending.length > 1 ? `Uploading ${sending.length} receipts` : 'Uploading receipt',
        detail: 'You can keep using ReceiptNest', progress, receiptId: null
      };
    }
    const latest = items[items.length - 1];
    if (!latest?.receipt) return null;
    const receipt = this.receipts.receipts().find(item => item.id === latest.receipt!.id) ?? latest.receipt;
    if (['uploaded', 'processing'].includes(receipt.status)) {
      return { kind: 'reading', title: 'Reading your receipt…', detail: 'Saved. The details will fill in by themselves.', progress: null, receiptId: receipt.id };
    }
    const amount = this.receipts.getEffectiveAmount(receipt);
    const name = receipt.merchant?.canonicalName || 'Receipt';
    const review = receipt.status !== 'final';
    return {
      kind: review ? 'review' : 'ready', title: review ? 'Ready for a quick check' : 'Your receipt is ready',
      detail: amount === null ? name : `${name} · ${money.format(amount)}`, progress: null, receiptId: receipt.id
    };
  });

  private readonly clearWhenReady = effect(() => {
    const kind = this.activity()?.kind;
    clearTimeout(this.readyTimer);
    if (kind === 'ready') this.readyTimer = setTimeout(() => this.dismiss(), READY_MS);
  });

  start(file: File, scan: boolean): void {
    const item: UploadItem = { key: this.nextKey++, file, scan, state: 'sending', progress: 0 };
    this.items.update(items => [...items.filter(other => other.state !== 'saved'), item]);
    void this.send(item.key);
  }

  retry(): void {
    for (const item of this.items().filter(entry => entry.state === 'failed')) {
      this.patch(item.key, { state: 'sending', progress: 0, error: undefined, limit: false });
      void this.send(item.key);
    }
  }

  dismiss(): void {
    this.items.update(items => items.filter(item => item.state === 'sending'));
  }

  private async send(key: number): Promise<void> {
    await this.queue.run(async () => {
      const item = this.items().find(entry => entry.key === key);
      if (!item) return;
      try {
        const receipt = await this.receipts.uploadReceipt(
          item.file, progress => this.patch(key, { progress: progress.progress }), item.scan
        );
        this.patch(key, { state: 'saved', progress: 100, receipt });
      } catch (error) {
        const limit = (error as Error)?.message === 'FREE_PLAN_LIMIT_REACHED';
        this.patch(key, {
          state: 'failed', limit,
          error: limit
            ? `All ${this.appConfig.freePlanReceiptLimit()} receipts are used`
            : 'Check your connection'
        });
      }
    });
  }

  private patch(key: number, change: Partial<UploadItem>): void {
    this.items.update(items => items.map(item => item.key === key ? { ...item, ...change } : item));
  }
}
