import { Injectable } from '@angular/core';
import { PreloadingStrategy, Route } from '@angular/router';
import { EMPTY, Observable, catchError, switchMap, timer } from 'rxjs';

/** Once the app is open and quiet, fetch the pages one tap away so they open without a wait. */
@Injectable({ providedIn: 'root' })
export class IdlePreload implements PreloadingStrategy {
  preload(route: Route, load: () => Observable<unknown>): Observable<unknown> {
    if (!route.data?.['preload'] || typeof location === 'undefined' || !location.pathname.startsWith('/app')) return EMPTY;
    const saving = (navigator as { connection?: { saveData?: boolean } }).connection?.saveData;
    return saving ? EMPTY : timer(1500).pipe(switchMap(load), catchError(() => EMPTY));
  }
}
