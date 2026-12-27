import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { Router } from '@angular/router';

import { ReceiptUploadsService } from '../../services/receipt-uploads.service';

/** Upload progress that stays above the tabs from the tap on "Upload" to the finished receipt. */
@Component({
  selector: 'app-upload-activity',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (activity(); as now) {
      <div class="card" role="status" [class.problem]="now.kind === 'failed' || now.kind === 'limit'">
        <button type="button" class="main" (click)="open()" [disabled]="now.kind === 'sending'">
          <span class="mark" aria-hidden="true">
            @switch (now.kind) {
              @case ('ready') { <svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5" /></svg> }
              @case ('sending') { <svg viewBox="0 0 24 24"><path d="M12 17V6m0 0l-4.5 4.5M12 6l4.5 4.5M5 20h14" /></svg> }
              @case ('reading') { <i></i> }
              @default { <svg viewBox="0 0 24 24"><path d="M12 7.5v5.5m0 3.5h.01" /></svg> }
            }
          </span>
          <span class="text"><strong>{{ now.title }}</strong><small>{{ now.detail }}</small></span>
        </button>
        @switch (now.kind) {
          @case ('sending') { <span class="percent">{{ now.progress }}%</span> }
          @case ('failed') { <button type="button" class="action" (click)="uploads.retry()">Retry</button> }
          @case ('limit') { <button type="button" class="action" (click)="upgrade()">Upgrade</button> }
          @case ('reading') { }
          @default { <button type="button" class="action" (click)="open()">View</button> }
        }
        @if (now.kind !== 'sending' && now.kind !== 'reading') {
          <button type="button" class="close" aria-label="Dismiss" (click)="uploads.dismiss()">×</button>
        }
        @if (now.kind === 'sending') { <span class="bar"><i [style.transform]="'scaleX(' + (now.progress ?? 0) / 100 + ')'"></i></span> }
      </div>
    }
  `,
  styles: `
    :host { display: block; }
    .card { position: relative; display: flex; align-items: center; gap: .25rem; overflow: hidden; margin: 0 .75rem .625rem; border: 1px solid rgb(167 243 208); border-radius: 1.125rem; background: rgb(236 253 245); color: rgb(6 78 59); padding: .25rem .375rem .25rem .25rem; box-shadow: 0 6px 20px rgb(15 23 42 / .1); animation: rise .28s cubic-bezier(.2, .8, .2, 1); }
    :host-context(.dark) .card { border-color: rgb(6 95 70); background: rgb(8 40 32); color: rgb(209 250 229); }
    .problem { border-color: rgb(253 230 138); background: rgb(255 251 235); color: rgb(120 53 15); }
    :host-context(.dark) .problem { border-color: rgb(120 53 15); background: rgb(48 28 8); color: rgb(254 243 199); }
    .main { display: flex; flex: 1; min-width: 0; min-height: 3.25rem; align-items: center; gap: .75rem; padding: 0 .5rem; text-align: left; }
    .main:disabled { cursor: default; }
    .mark { display: grid; flex: none; width: 1.75rem; height: 1.75rem; place-items: center; border-radius: 50%; background: rgb(5 150 105); color: white; }
    .problem .mark { background: rgb(217 119 6); }
    .mark svg { width: 1.1rem; height: 1.1rem; fill: none; stroke: currentColor; stroke-width: 2.4; stroke-linecap: round; stroke-linejoin: round; }
    .mark i { width: 1rem; height: 1rem; border: 2px solid rgb(255 255 255 / .4); border-top-color: white; border-radius: 50%; animation: spin .8s linear infinite; }
    .text { display: flex; min-width: 0; flex-direction: column; }
    strong { font-size: .84rem; font-weight: 700; line-height: 1.35; }
    small { overflow: hidden; font-size: .75rem; line-height: 1.4; opacity: .8; text-overflow: ellipsis; white-space: nowrap; }
    .percent { padding-right: .6rem; font-size: .8rem; font-variant-numeric: tabular-nums; font-weight: 700; }
    .action { flex: none; min-height: 2.5rem; border-radius: .75rem; padding: 0 .75rem; font-size: .84rem; font-weight: 700; color: rgb(4 120 87); }
    :host-context(.dark) .action { color: rgb(110 231 183); }
    .problem .action { color: rgb(146 64 14); }
    :host-context(.dark) .problem .action { color: rgb(252 211 77); }
    .close { flex: none; width: 2.25rem; height: 2.5rem; font-size: 1.25rem; opacity: .6; }
    .bar { position: absolute; inset: auto 0 0; height: 3px; background: rgb(16 185 129 / .2); }
    .bar i { display: block; height: 100%; background: rgb(16 185 129); transform-origin: left; transition: transform .25s linear; }
    @keyframes rise { from { opacity: 0; transform: translateY(100%); } }
    @keyframes spin { to { transform: rotate(1turn); } }
  `
})
export class UploadActivityComponent {
  readonly uploads = inject(ReceiptUploadsService);
  private readonly router = inject(Router);
  readonly activity = this.uploads.activity;

  open(): void {
    const id = this.activity()?.receiptId;
    if (!id) return;
    if (this.activity()?.kind !== 'reading') this.uploads.dismiss();
    void this.router.navigate(['/app/receipt', id]);
  }

  upgrade(): void {
    this.uploads.dismiss();
    void this.router.navigate(['/app/pricing'], { queryParams: { limit: 'free' } });
  }
}
