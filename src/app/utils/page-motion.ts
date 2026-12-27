import { Location } from '@angular/common';
import { inject } from '@angular/core';
import { ActivatedRouteSnapshot, Router, ViewTransitionInfo } from '@angular/router';

/** How far into the app a page is. Moving deeper slides forward, returning slides back. */
function depth(root: ActivatedRouteSnapshot): number {
  let path = '', route: ActivatedRouteSnapshot | null = root;
  while (route) {
    if (route.routeConfig?.path) path += '/' + route.routeConfig.path;
    route = route.firstChild;
  }
  if (!path.startsWith('/app')) return -1;
  return /^\/app\/(receipt|folders\/:id|categories|pricing|help|admin)/.test(path) ? 1 : 0;
}

/** Only phones and tablets animate, and only between a list and what it opens. Tabs switch at once. */
export function movePage({ transition, from, to }: ViewTransitionInfo): void {
  const root = document.documentElement;
  const before = depth(from), after = depth(to);
  const small = window.matchMedia('(max-width: 1023.98px)').matches;
  if (!small || before < 0 || after < 0 || before === after) {
    transition.skipTransition();
    return;
  }
  const name = after > before ? 'page-forward' : 'page-back';
  root.classList.add(name);
  void transition.finished.finally(() => root.classList.remove(name));
}

/** Returns to the previous page and its scroll position, or to `fallback` when the app was opened here. */
export function injectGoBack(fallback: string): () => void {
  const location = inject(Location), router = inject(Router);
  return () => {
    const state = location.getState() as { navigationId?: number } | null;
    if ((state?.navigationId ?? 1) > 1) location.back();
    else void router.navigateByUrl(fallback);
  };
}
