import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';

import { Receipt } from '../../models/receipt.model';
import { ReceiptService } from '../../services/receipt.service';

// The same palette and hash as the native app, so a merchant keeps its color on both.
const COLORS = [
  '#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981', '#06b6d4', '#3b82f6', '#ef4444', '#14b8a6', '#f97316'
];
const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' });

export function merchantColor(name: string): string {
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = ((hash + name.charCodeAt(i)) * 37) % 1_000_000_007;
  return COLORS[hash % COLORS.length];
}

export function merchantInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word));
  if (!words.length) return '?';
  const first = words[0].match(/[\p{L}\p{N}]/u)![0];
  const last = words.length > 1 ? words[words.length - 1].match(/[\p{L}\p{N}]/u)![0] : '';
  return (first + last).toUpperCase();
}

/** One receipt as the native app shows it: merchant, date, category and amount. */
@Component({
  selector: 'app-receipt-row',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (reading()) {
      <span class="avatar reading" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M8 9h8M8 12h8M8 15h5" />
        </svg>
      </span>
      <span class="text">
        <span class="merchant">Reading your receipt…</span>
        <span class="track"><i></i></span>
      </span>
    } @else {
      <span class="avatar" aria-hidden="true" [style.color]="color()" [style.background-color]="color() + '20'">{{ initials() }}</span>
      <span class="text">
        <span class="merchant">{{ merchant() }}</span>
        <span class="meta">
          {{ date() }}
          @if (receipt().category?.name) { <b aria-hidden="true">·</b> {{ receipt().category?.name }} }
        </span>
      </span>
      <span class="amount">
        {{ amount() }}
        @if (receipt().status === 'needs_review') { <small>Review</small> }
      </span>
    }
  `,
  styles: `
    :host { display: flex; align-items: center; gap: .875rem; min-height: 4rem; padding: .625rem .25rem; border-radius: .875rem; cursor: pointer; content-visibility: auto; contain-intrinsic-size: auto 4rem; user-select: none; -webkit-user-select: none; }
    :host(:active) { background: rgb(15 23 42 / .05); }
    :host-context(.dark):host(:active) { background: rgb(255 255 255 / .06); }
    .avatar { display: grid; flex: none; width: 2.625rem; height: 2.625rem; place-items: center; border-radius: .75rem; font-size: .9375rem; font-weight: 700; letter-spacing: .02em; }
    .text { display: flex; flex: 1; min-width: 0; flex-direction: column; gap: .1875rem; }
    .merchant { overflow: hidden; color: rgb(15 23 42); font-size: .9375rem; font-weight: 600; letter-spacing: -.01em; text-overflow: ellipsis; white-space: nowrap; }
    .meta { overflow: hidden; color: rgb(100 116 139); font-size: .8125rem; text-overflow: ellipsis; white-space: nowrap; }
    .meta b { margin: 0 .2rem; }
    .amount { display: flex; flex: none; flex-direction: column; align-items: flex-end; gap: .125rem; color: rgb(15 23 42); font-size: .9375rem; font-variant-numeric: tabular-nums; font-weight: 700; letter-spacing: -.02em; }
    small { border-radius: 1rem; background: rgb(254 243 199); color: rgb(146 64 14); padding: .05rem .45rem; font-size: .6875rem; font-weight: 600; letter-spacing: 0; }
    :host-context(.dark) .merchant, :host-context(.dark) .amount { color: white; }
    :host-context(.dark) .meta { color: rgb(148 163 184); }
    :host-context(.dark) small { background: rgb(120 53 15 / .5); color: rgb(252 211 77); }
    .reading { background: rgb(16 185 129 / .14); color: rgb(5 150 105); animation: pulse 1.2s ease-in-out infinite alternate; }
    .reading svg { width: 1.375rem; height: 1.375rem; }
    .track { position: relative; overflow: hidden; height: .25rem; max-width: 12rem; margin-top: .25rem; border-radius: 1rem; background: rgb(16 185 129 / .15); }
    .track i { position: absolute; inset: 0 60% 0 0; border-radius: inherit; background: rgb(16 185 129); animation: slide 1.3s ease-in-out infinite; }
    @keyframes pulse { from { opacity: .55; } to { opacity: 1; } }
    @keyframes slide { from { transform: translateX(-100%); } to { transform: translateX(250%); } }
  `
})
export class ReceiptRowComponent {
  readonly receipt = input.required<Receipt>();
  private readonly receipts = inject(ReceiptService);

  readonly reading = computed(() => ['uploaded', 'processing'].includes(this.receipt().status));
  readonly merchant = computed(() => {
    const receipt = this.receipt();
    return receipt.merchant?.canonicalName || receipt.merchant?.rawName ||
      receipt.extraction?.supplierName?.value || receipt.file?.originalName || 'Unknown merchant';
  });
  readonly color = computed(() => merchantColor(this.merchant()));
  readonly initials = computed(() => merchantInitials(this.merchant()));
  readonly date = computed(() => {
    const date = this.receipts.getEffectiveDate(this.receipt());
    return date ? day.format(date) : 'No date';
  });
  readonly amount = computed(() => {
    const amount = this.receipts.getEffectiveAmount(this.receipt());
    return amount === null ? '—' : money.format(amount);
  });
}
