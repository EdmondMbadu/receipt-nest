import { Injectable, signal } from '@angular/core';

/** Matches Tailwind's `sm` breakpoint, where the layout changes from phone to larger screens. */
@Injectable({ providedIn: 'root' })
export class ViewportService {
  private readonly query = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 639.98px)') : null;

  readonly phone = signal(this.query?.matches ?? false);

  constructor() {
    this.query?.addEventListener('change', event => this.phone.set(event.matches));
  }
}
