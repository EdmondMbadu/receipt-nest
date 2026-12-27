import { inject } from '@angular/core';
import { CanActivateFn, Router, UrlTree } from '@angular/router';

import { AuthService } from '../services/auth.service';

export const authGuard: CanActivateFn = async (_route, state): Promise<boolean | UrlTree> => {
  const authService = inject(AuthService);
  const router = inject(Router);
  const login = () => router.createUrlTree(['/login'], { queryParams: { redirect: state.url } });

  // A returning visitor opens the app at once. If Firebase then reports that the
  // session has ended, they are taken to sign in just as before.
  if (authService.resumeCachedSession()) {
    void authService.waitForInitialization().then(() => {
      if (!authService.isAuthenticated()) void router.navigateByUrl(login(), { replaceUrl: true });
    });
    return true;
  }

  await authService.waitForAuthState();
  await authService.waitForInitialization();

  return authService.isAuthenticated() ? true : login();
};
