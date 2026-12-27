import { DOCUMENT, isPlatformBrowser } from '@angular/common';
import { Component, PLATFORM_ID, inject } from '@angular/core';
import { NavigationEnd, NavigationStart, Router, RouterOutlet } from '@angular/router';

@Component({
  selector: 'app-root',
  imports: [RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App {
  protected readonly title = 'receipt-nest';

  constructor() {
    const router = inject(Router);
    const document = inject(DOCUMENT);
    const root = document.documentElement;
    if (!isPlatformBrowser(inject(PLATFORM_ID))) return;
    const page = (url: string) => url.split(/[?#]/)[0];
    let settled: ReturnType<typeof setTimeout> | undefined;
    router.events.subscribe(event => {
      if (event instanceof NavigationStart && page(event.url) !== page(router.url)) {
        // Otherwise the next page appears part-way down and glides to its position.
        clearTimeout(settled);
        root.classList.add('changing-page');
      } else if (event instanceof NavigationEnd) {
        root.classList.remove('app-starting');
        document.getElementById('starting')?.remove();
        settled = setTimeout(() => root.classList.remove('changing-page'), 400);
      }
    });
  }
}
