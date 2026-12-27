import { ApplicationConfig, provideBrowserGlobalErrorListeners, provideZonelessChangeDetection } from '@angular/core';
import { provideClientHydration, withEventReplay } from '@angular/platform-browser';
import { provideRouter, TitleStrategy, withInMemoryScrolling, withPreloading, withViewTransitions } from '@angular/router';

import { routes } from './app.routes';
import { AppTitleStrategy } from './app-title.strategy';
import { IdlePreload } from './utils/idle-preload';
import { movePage } from './utils/page-motion';

export const appConfig: ApplicationConfig = {
  providers: [
    provideBrowserGlobalErrorListeners(),
    provideClientHydration(withEventReplay()),
    provideZonelessChangeDetection(),
    {
      provide: TitleStrategy,
      useClass: AppTitleStrategy
    },
    provideRouter(routes, withInMemoryScrolling({
      // Going back returns to the same place in the list. New pages open at the top.
      scrollPositionRestoration: 'enabled',
      anchorScrolling: 'enabled'
    }), withPreloading(IdlePreload), withViewTransitions({ skipInitialTransition: true, onViewTransitionCreated: movePage }))
  ]
};
