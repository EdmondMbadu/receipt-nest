import { Injectable, signal } from '@angular/core';

export type ReceiptLayout = 'list' | 'grid';
const LAYOUT_KEY = 'rn_receipt_layout';

/** Keeps the dashboard exactly as it was left while someone looks at a receipt. */
@Injectable({ providedIn: 'root' })
export class HomeViewService {
  readonly visibleMonthCount = signal(2);
  readonly phoneLayout = signal<ReceiptLayout>(this.savedLayout());

  setPhoneLayout(layout: ReceiptLayout): void {
    this.phoneLayout.set(layout);
    try { localStorage.setItem(LAYOUT_KEY, layout); } catch { /* Remembered for this visit only. */ }
  }

  private savedLayout(): ReceiptLayout {
    try { return localStorage.getItem(LAYOUT_KEY) === 'grid' ? 'grid' : 'list'; } catch { return 'list'; }
  }
}
