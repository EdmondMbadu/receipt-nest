import { Directive, ElementRef, OnDestroy, OnInit, inject, input, output } from '@angular/core';

/**
 * Follows a finger and closes a drawer or bottom sheet when it is flung or
 * dragged far enough. Vertical drags start on `[data-sheet-grip]`, so the
 * contents of a sheet still scroll normally.
 */
@Directive({ selector: '[appSwipeDismiss]', standalone: true })
export class SwipeDismissDirective implements OnInit, OnDestroy {
  readonly appSwipeDismiss = input.required<'left' | 'down'>();
  readonly swipeDisabled = input(false);
  readonly dismissed = output<void>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private start: { x: number; y: number; at: number } | null = null;
  private dragging = false;
  private distance = 0;

  private readonly onStart = (event: TouchEvent) => {
    if (this.swipeDisabled() || event.touches.length !== 1) return;
    const grip = (event.target as Element | null)?.closest('[data-sheet-grip]');
    if (this.appSwipeDismiss() === 'down' && !grip) return;
    this.start = { x: event.touches[0].clientX, y: event.touches[0].clientY, at: event.timeStamp };
    this.dragging = false;
    this.distance = 0;
  };

  private readonly onMove = (event: TouchEvent) => {
    if (!this.start) return;
    const dx = event.touches[0].clientX - this.start.x, dy = event.touches[0].clientY - this.start.y;
    const down = this.appSwipeDismiss() === 'down';
    if (!this.dragging) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
      const intended = down ? dy > 0 && dy > Math.abs(dx) : dx < 0 && -dx > Math.abs(dy);
      if (!intended) { this.start = null; return; }
      this.dragging = true;
      this.host.style.transition = 'none';
      this.host.style.animation = 'none';
    }
    if (event.cancelable) event.preventDefault();
    this.distance = Math.max(0, down ? dy : -dx);
    this.host.style.transform = down ? `translateY(${this.distance}px)` : `translateX(${-this.distance}px)`;
  };

  private readonly onEnd = (event: TouchEvent) => {
    if (!this.start || !this.dragging) { this.start = null; return; }
    const speed = this.distance / Math.max(1, event.timeStamp - this.start.at);
    const size = this.appSwipeDismiss() === 'down' ? this.host.offsetHeight : this.host.offsetWidth;
    this.start = null;
    this.dragging = false;
    this.host.style.transition = 'transform 200ms cubic-bezier(.2, .8, .2, 1)';
    if (event.type !== 'touchcancel' && (this.distance > size * .3 || (speed > .5 && this.distance > 24))) {
      this.host.style.transform = this.appSwipeDismiss() === 'down' ? 'translateY(100%)' : 'translateX(-100%)';
      setTimeout(() => { this.reset(); this.dismissed.emit(); }, 180);
    } else {
      this.host.style.transform = 'none';
      setTimeout(() => this.reset(), 200);
    }
  };

  ngOnInit(): void {
    this.host.addEventListener('touchstart', this.onStart, { passive: true });
    this.host.addEventListener('touchmove', this.onMove, { passive: false });
    this.host.addEventListener('touchend', this.onEnd);
    this.host.addEventListener('touchcancel', this.onEnd);
  }

  ngOnDestroy(): void {
    this.host.removeEventListener('touchstart', this.onStart);
    this.host.removeEventListener('touchmove', this.onMove);
    this.host.removeEventListener('touchend', this.onEnd);
    this.host.removeEventListener('touchcancel', this.onEnd);
  }

  private reset(): void {
    this.host.style.transform = this.host.style.transition = '';
  }
}
