import {
  ChangeDetectionStrategy, Component, ElementRef, OnDestroy, afterNextRender, computed, effect, inject, input, untracked
} from '@angular/core';

import { Receipt, receiptScanPath } from '../../models/receipt.model';
import { ReceiptMediaService } from '../../services/receipt-media.service';

/** A receipt preview that loads only when it is about to be seen. */
@Component({
  selector: 'app-receipt-thumb',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (thumb().url; as url) {
      <img [src]="url" [alt]="label()" decoding="async" [class.top]="fromTop()" />
      @if (pdf()) { <span class="badge">PDF</span> }
    } @else if (thumb().state === 'unavailable') {
      <span class="icon" role="img" [attr.aria-label]="label()">{{ pdf() ? '📄' : '🧾' }}</span>
    } @else {
      <span class="waiting" aria-hidden="true"></span>
    }
  `,
  styles: `
    :host { position: absolute; inset: 0; display: block; overflow: hidden; background: rgb(241 245 249); contain: strict; }
    :host-context(.dark) { background: rgb(30 41 59); }
    img { width: 100%; height: 100%; object-fit: cover; }
    img.top { object-position: top; }
    .icon { display: grid; height: 100%; place-items: center; font-size: 1.5rem; }
    .waiting { position: absolute; inset: 0; animation: breathe 1.4s ease-in-out infinite alternate; background: rgb(226 232 240); }
    :host-context(.dark) .waiting { background: rgb(51 65 85); }
    .badge { position: absolute; left: .4rem; top: .4rem; border-radius: .4rem; background: rgb(244 63 94 / .92); color: white; padding: .15rem .4rem; font-size: .6rem; font-weight: 600; }
    @keyframes breathe { from { opacity: .35; } to { opacity: .9; } }
  `
})
export class ReceiptThumbComponent implements OnDestroy {
  readonly receipt = input.required<Receipt>();

  private readonly media = inject(ReceiptMediaService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private observer?: IntersectionObserver;
  private near = false;

  readonly thumb = computed(() => this.media.thumb(this.receipt())());
  readonly fromTop = computed(() => !!receiptScanPath(this.receipt()));
  readonly pdf = computed(() => this.receipt().file?.mimeType === 'application/pdf' ||
    !!this.receipt().file?.originalName?.toLowerCase().endsWith('.pdf'));
  readonly label = computed(() => this.receipt().merchant?.canonicalName ||
    this.receipt().file?.originalName || 'Receipt');

  constructor() {
    // A finished scan replaces the photo's path, so ask again when it changes.
    effect(() => { this.receipt(); untracked(() => this.request()); });
    afterNextRender(() => {
      if (typeof IntersectionObserver === 'undefined') { this.near = true; this.request(); return; }
      this.observer = new IntersectionObserver(entries => {
        this.near = entries[entries.length - 1].isIntersecting;
        this.request();
      }, { rootMargin: '300px' });
      this.observer.observe(this.host.nativeElement);
    });
  }

  private request(): void {
    if (this.near) this.media.load(this.receipt(), () => this.near);
  }

  ngOnDestroy(): void {
    this.near = false;
    this.observer?.disconnect();
  }
}
