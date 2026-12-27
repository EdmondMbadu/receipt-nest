import { bootstrapApplication } from '@angular/platform-browser';
import { appConfig } from './app/app.config';
import { App } from './app/app';

// Fetch the signed-in pages side by side instead of one after another.
if (/^\/app(\/|$)/.test(location.pathname)) {
  void import('./app/guards/auth.guard');
  if (!/^\/app\/(receipt|pricing|admin)/.test(location.pathname)) void import('./app/features/app-shell/app-shell.component');
  if (/^\/app\/?$/.test(location.pathname)) void import('./app/features/home/home.component');
}

bootstrapApplication(App, appConfig)
  .catch((err) => console.error(err));
