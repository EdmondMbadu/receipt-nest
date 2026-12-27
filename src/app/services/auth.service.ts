import { Injectable, PLATFORM_ID, computed, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import {
  Auth,
  EmailAuthProvider,
  GoogleAuthProvider,
  OAuthProvider,
  User,
  UserCredential,
  browserLocalPersistence,
  browserSessionPersistence,
  confirmPasswordReset as firebaseConfirmPasswordReset,
  createUserWithEmailAndPassword,
  getAuth,
  getAdditionalUserInfo,
  getIdToken,
  indexedDBLocalPersistence,
  initializeAuth,
  onAuthStateChanged,
  reload,
  reauthenticateWithCredential,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updatePassword,
  verifyPasswordResetCode as firebaseVerifyPasswordResetCode
} from 'firebase/auth';
import {
  Firestore,
  Timestamp,
  doc,
  getDoc,
  getFirestore,
  onSnapshot,
  serverTimestamp,
  setDoc,
  Unsubscribe,
  updateDoc
} from 'firebase/firestore';
import { getFunctions, httpsCallable } from 'firebase/functions';

import { app } from '../../../environments/environments';
import { NotificationSettings, SignupSource, UserProfile } from '../models/user.model';
import { trackSignup } from '../utils/signup-analytics';
import { clearLocal } from '../utils/local-store';
import { clearCachedSession, readCachedSession, writeCachedSession } from '../utils/session-cache';

const LAST_SEEN_UPDATE_INTERVAL_MS = 5 * 60 * 1000;

@Injectable({
  providedIn: 'root'
})
export class AuthService {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly isBrowser = isPlatformBrowser(this.platformId);
  private readonly auth: Auth | null;
  private readonly db: Firestore | null;
  private readonly functions: ReturnType<typeof getFunctions> | null;

  /** False when this page was started for an existing session, without the sign-in popup code. */
  private popupReady = true;
  private initialized = false;
  private readonly initPromise: Promise<void>;
  private userProfileUnsubscribe: Unsubscribe | null = null;
  private lastSeenWriteAt = 0;
  private lastSeenUpdateInFlight = false;
  private readonly defaultNotificationSettings: NotificationSettings = {
    onboardingEmails: true,
    receiptProcessing: true,
    productUpdates: false,
    securityAlerts: true,
    weeklySummaryEmails: true,
    monthlySummaryEmails: true,
    weeklySummaryPush: true,
    monthlySummaryPush: true
  };

  readonly user = signal<UserProfile | null>(null);
  readonly isLoading = signal<boolean>(true);
  readonly isAuthenticated = computed<boolean>(() => !!this.user());

  constructor() {
    if (!this.isBrowser) {
      this.auth = null;
      this.db = null;
      this.functions = null;
      this.isLoading.set(false);
      this.initialized = true;
      this.initPromise = Promise.resolve();
      return;
    }

    this.auth = this.startAuth();
    this.db = getFirestore(app);
    this.functions = getFunctions(app);
    this.registerLastSeenTracking();

    const auth = this.requireAuth();
    this.initPromise = new Promise((resolve) => {
      onAuthStateChanged(auth, async (firebaseUser) => {
        let authStateSettled = false;
        const settleAuthState = () => {
          if (authStateSettled) {
            return;
          }

          authStateSettled = true;
          this.finishInit(resolve);
        };

        try {
          if (!firebaseUser) {
            this.endLocalSession();
            return;
          }

          if (this.user() && this.user()?.id !== firebaseUser.uid) {
            // Another account signed in since the last visit.
            this.endLocalSession();
          }

          const userProfile = await this.loadSignedInUserProfile(firebaseUser);
          if (!userProfile) {
            return;
          }

          const lastLoginAt = this.parseLastLoginTimestamp(firebaseUser.metadata.lastSignInTime);
          settleAuthState();
          void this.runPostSignInSync(firebaseUser.uid, userProfile, lastLoginAt, firebaseUser.emailVerified);
        } catch (error) {
          console.error('Failed to load auth state', error);
          // A dropped connection must not sign out someone Firebase still recognizes.
          if (firebaseUser && this.user()?.id === firebaseUser.uid) {
            this.subscribeToUserProfile(firebaseUser.uid);
          } else {
            this.user.set(null);
          }
        } finally {
          settleAuthState();
        }
      });
    });
  }

  /**
   * On phones and Safari, getAuth() downloads Google's sign-in frame before it
   * reports the current user. That is needed on the sign-in page and wasted
   * time for someone who is already signed in.
   */
  private startAuth(): Auth {
    if (globalThis.location.pathname.startsWith('/app') && readCachedSession()) {
      try {
        const auth = initializeAuth(app, {
          persistence: [indexedDBLocalPersistence, browserLocalPersistence, browserSessionPersistence]
        });
        this.popupReady = false;
        return auth;
      } catch {
        // Auth was already started elsewhere on this page.
      }
    }
    return getAuth(app);
  }

  /** The sign-in pages need the popup code, which must be ready before the button is tapped. */
  preparePopupSignIn(): void {
    if (!this.isBrowser || this.popupReady) return;
    this.popupReady = true;
    void this.initPromise.then(() => {
      if (this.user()) return;
      // The session that skipped it has ended. A fresh page starts with it.
      clearCachedSession();
      globalThis.location.reload();
    });
  }

  private finishInit(resolve: () => void) {
    this.isLoading.set(false);
    if (!this.initialized) {
      this.initialized = true;
      resolve();
    }
  }

  private async loadOrCreateUserProfile(
    uid: string,
    email: string,
    lastLoginAt: Timestamp | null,
    authCreatedAt: Timestamp | null
  ): Promise<UserProfile> {
    const db = this.requireDb();
    const userRef = doc(db, 'users', uid);
    const snapshot = await getDoc(userRef);

    if (snapshot.exists()) {
      const data = snapshot.data() as UserProfile;
      const repairs: Partial<UserProfile> = {};

      if (!data.email?.trim() && email.trim()) {
        repairs.email = email.trim();
      }

      if (!(data.createdAt instanceof Timestamp) && authCreatedAt) {
        repairs.createdAt = authCreatedAt;
      }

      if (Object.keys(repairs).length > 0) {
        await setDoc(
          userRef,
          {
            ...repairs,
            updatedAt: serverTimestamp()
          },
          { merge: true }
        );
      }

      return {
        ...data,
        ...repairs,
        id: uid,
        notificationSettings: this.getDefaultNotificationSettings(data)
      };
    }

    const profile: UserProfile = {
      id: uid,
      firstName: '',
      lastName: '',
      email,
      receiptCount: 0,
      lastLoginAt: lastLoginAt ?? undefined,
      role: 'user',
      notificationSettings: this.getDefaultNotificationSettings(),
      createdAt: authCreatedAt ?? serverTimestamp(),
      updatedAt: serverTimestamp()
    };

    await setDoc(userRef, profile);
    return profile;
  }

  private async loadSignedInUserProfile(firebaseUser: User): Promise<UserProfile | null> {
    if (!firebaseUser.emailVerified) {
      const activeUser = this.auth?.currentUser;
      const existingProfile = this.user();
      if (
        existingProfile?.id === firebaseUser.uid &&
        activeUser?.uid === firebaseUser.uid &&
        activeUser.emailVerified
      ) {
        return existingProfile;
      }

      this.endLocalSession();
      return null;
    }

    const lastLoginAt = this.parseLastLoginTimestamp(firebaseUser.metadata.lastSignInTime);
    const authCreatedAt = this.parseLastLoginTimestamp(firebaseUser.metadata.creationTime);
    const userProfile = await this.loadOrCreateUserProfile(
      firebaseUser.uid,
      firebaseUser.email ?? '',
      lastLoginAt,
      authCreatedAt
    );
    const activeUser = this.auth?.currentUser;
    if (!activeUser || activeUser.uid !== firebaseUser.uid || !activeUser.emailVerified) {
      return null;
    }

    this.user.set(userProfile);
    writeCachedSession(userProfile);
    this.subscribeToUserProfile(firebaseUser.uid);
    return userProfile;
  }

  private async syncLastLoginAt(
    uid: string,
    currentValue: UserProfile['lastLoginAt'] | undefined,
    nextValue: Timestamp | null
  ): Promise<void> {
    if (!nextValue) {
      return;
    }

    const currentMillis = currentValue instanceof Timestamp ? currentValue.toMillis() : null;
    if (currentMillis === nextValue.toMillis()) {
      return;
    }

    const db = this.requireDb();
    await setDoc(
      doc(db, 'users', uid),
      {
        lastLoginAt: nextValue,
        updatedAt: serverTimestamp()
      },
      { merge: true }
    );
  }

  private async runPostSignInSync(
    uid: string,
    userProfile: UserProfile,
    lastLoginAt: Timestamp | null,
    emailVerified: boolean
  ): Promise<void> {
    const tasks: Array<Promise<unknown>> = [
      this.syncLastLoginAt(uid, userProfile.lastLoginAt, lastLoginAt),
      this.syncLastSeenAt(uid, true)
    ];

    // The server ignores repeats, but there is no reason to ask on every visit.
    if (emailVerified && !userProfile.welcomeEmailSent) {
      tasks.push(this.sendWelcomeEmailIfNeeded());
    }

    const results = await Promise.allSettled(tasks);
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('Post sign-in sync failed', result.reason);
      }
    }
  }

  private parseLastLoginTimestamp(value: string | undefined): Timestamp | null {
    if (!value) {
      return null;
    }

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      return null;
    }

    return Timestamp.fromDate(parsed);
  }

  async registerUser(form: {
    firstName: string;
    lastName: string;
    email: string;
    password: string;
    signupSource: SignupSource;
  }): Promise<UserCredential> {
    const auth = this.requireAuth();
    const db = this.requireDb();
    const credential = await createUserWithEmailAndPassword(auth, form.email, form.password);

    const profile: UserProfile = {
      id: credential.user.uid,
      firstName: form.firstName,
      lastName: form.lastName,
      email: form.email,
      signupSource: form.signupSource,
      receiptCount: 0,
      role: 'user',
      notificationSettings: this.getDefaultNotificationSettings(),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    };

    await Promise.all([
      setDoc(doc(db, 'users', credential.user.uid), profile).then(() => trackSignup('email', credential.user.uid)),
      this.sendVerificationEmail()
    ]);

    return credential;
  }

  async login(email: string, password: string) {
    const auth = this.requireAuth();
    const credential = await signInWithEmailAndPassword(auth, email, password);
    const user = credential.user;

    if (!user.emailVerified) {
      await this.sendVerificationEmail();
      const error: any = new Error('Email not verified');
      error.code = 'auth/email-not-verified';
      throw error;
    }

    await this.finishSignIn(credential);
  }

  async loginWithGoogle(signupSource?: SignupSource) {
    const auth = this.requireAuth();
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const credential = await signInWithPopup(auth, provider);
    await this.finishSignIn(credential);
    if (getAdditionalUserInfo(credential)?.isNewUser) trackSignup('google', credential.user.uid);
    await this.saveSignupSourceForNewSocialUser(credential, signupSource);
  }

  async loginWithApple(signupSource?: SignupSource) {
    const auth = this.requireAuth();
    const provider = new OAuthProvider('apple.com');
    provider.addScope('email');
    provider.addScope('name');
    provider.setCustomParameters({ locale: 'en' });
    try {
      const credential = await this.withPopupTimeout(signInWithPopup(auth, provider), 'Apple');
      await this.finishSignIn(credential);
      if (getAdditionalUserInfo(credential)?.isNewUser) trackSignup('apple', credential.user.uid);
      await this.saveSignupSourceForNewSocialUser(credential, signupSource);
    } catch (error: any) {
      if (error?.code === 'auth/operation-not-allowed') {
        throw new Error('Apple sign-in is not enabled in Firebase Authentication.');
      }
      if (error?.code === 'auth/unauthorized-domain') {
        throw new Error('This domain is not authorized for Firebase Authentication.');
      }
      throw error;
    }
  }

  private async finishSignIn(credential: UserCredential): Promise<void> {
    const userProfile = await this.withAuthOperationTimeout(
      this.loadSignedInUserProfile(credential.user),
      'Loading your account after sign-in'
    );
    if (!userProfile) {
      const error: any = new Error('Please verify your email to sign in.');
      error.code = 'auth/email-not-verified';
      throw error;
    }
  }

  private async saveSignupSourceForNewSocialUser(
    credential: UserCredential,
    signupSource?: SignupSource
  ): Promise<void> {
    if (!signupSource || !getAdditionalUserInfo(credential)?.isNewUser) {
      return;
    }

    await updateDoc(doc(this.requireDb(), 'users', credential.user.uid), { signupSource });
  }

  async sendVerificationEmail(): Promise<void> {
    const auth = this.requireAuth();
    const functions = this.requireFunctions();
    const user = auth.currentUser;
    if (!user) {
      const error: any = new Error('No signed-in user to verify');
      error.code = 'auth/no-current-user';
      throw error;
    }

    const callable = httpsCallable(functions, 'sendVerificationEmail');
    await callable({});
  }

  async sendPasswordReset(email: string): Promise<void> {
    if (!email) {
      const error: any = new Error('Please enter a valid email address.');
      error.code = 'auth/invalid-email';
      throw error;
    }

    const functions = this.requireFunctions();
    const callable = httpsCallable<{ email: string }, { ok: boolean }>(functions, 'sendPasswordResetEmail');
    await callable({ email });
  }

  async resumeVerifiedSession(): Promise<boolean> {
    if (!this.isBrowser) {
      return false;
    }

    await this.waitForInitialization();
    const auth = this.requireAuth();
    const currentUser = auth.currentUser;
    if (!currentUser) {
      return false;
    }

    try {
      await reload(currentUser);
      if (!currentUser.emailVerified) {
        return false;
      }

      await getIdToken(currentUser, true);

      const profile = await this.withAuthOperationTimeout(
        this.loadSignedInUserProfile(currentUser),
        'Loading your verified account'
      );
      if (!profile) {
        return false;
      }

      const lastLoginAt = this.parseLastLoginTimestamp(currentUser.metadata.lastSignInTime);
      void this.runPostSignInSync(currentUser.uid, profile, lastLoginAt, true);
      return true;
    } catch (error) {
      console.error('Failed to resume verified session', error);
      return false;
    }
  }

  async verifyPasswordResetCode(oobCode: string): Promise<string> {
    const auth = this.requireAuth();
    return firebaseVerifyPasswordResetCode(auth, oobCode);
  }

  async confirmPasswordReset(oobCode: string, newPassword: string): Promise<void> {
    const auth = this.requireAuth();
    await firebaseConfirmPasswordReset(auth, oobCode, newPassword);
  }

  async logout() {
    const auth = this.requireAuth();
    this.clearUserProfileSubscription();
    await signOut(auth);
    this.lastSeenWriteAt = 0;
    this.endLocalSession();
  }

  /** Forget the signed-in person and everything cached for them on this device. */
  private endLocalSession(): void {
    this.clearUserProfileSubscription();
    clearCachedSession();
    if (this.user()) void clearLocal();
    this.user.set(null);
  }

  getDefaultNotificationSettings(profile?: { notificationSettings?: NotificationSettings } | null): NotificationSettings {
    const settings = profile?.notificationSettings;
    const weeklySummaryEmails = settings?.weeklySummaryEmails ?? this.defaultNotificationSettings.weeklySummaryEmails;
    const monthlySummaryEmails = settings?.monthlySummaryEmails ?? this.defaultNotificationSettings.monthlySummaryEmails;
    return {
      onboardingEmails: settings?.onboardingEmails ?? true,
      receiptProcessing: settings?.receiptProcessing ?? this.defaultNotificationSettings.receiptProcessing,
      productUpdates: settings?.productUpdates ?? this.defaultNotificationSettings.productUpdates,
      securityAlerts: settings?.securityAlerts ?? this.defaultNotificationSettings.securityAlerts,
      weeklySummaryEmails,
      monthlySummaryEmails,
      weeklySummaryPush: settings?.weeklySummaryPush ?? weeklySummaryEmails,
      monthlySummaryPush: settings?.monthlySummaryPush ?? monthlySummaryEmails
    };
  }

  isCurrentUserPasswordAuth(): boolean {
    const currentUser = this.auth?.currentUser;
    if (!currentUser) {
      return false;
    }
    return currentUser.providerData.some((provider) => provider.providerId === 'password');
  }

  async updateProfileInfo(payload: { firstName: string; lastName: string }): Promise<void> {
    const db = this.requireDb();
    const user = this.user();
    if (!user) {
      throw new Error('User not authenticated.');
    }

    const firstName = payload.firstName.trim();
    const lastName = payload.lastName.trim();

    await updateDoc(doc(db, 'users', user.id), {
      firstName,
      lastName,
      updatedAt: serverTimestamp()
    });

    this.user.update((current) => {
      if (!current) return current;
      return {
        ...current,
        firstName,
        lastName,
        updatedAt: serverTimestamp()
      };
    });
  }

  async updateNotificationSettings(notificationSettings: NotificationSettings): Promise<void> {
    const db = this.requireDb();
    const user = this.user();
    if (!user) {
      throw new Error('User not authenticated.');
    }

    const normalized = this.getDefaultNotificationSettings({ notificationSettings });
    await updateDoc(doc(db, 'users', user.id), {
      notificationSettings: normalized,
      updatedAt: serverTimestamp()
    });

    this.user.update((current) => {
      if (!current) return current;
      return {
        ...current,
        notificationSettings: normalized,
        updatedAt: serverTimestamp()
      };
    });
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    if (!this.isCurrentUserPasswordAuth()) {
      throw new Error('Password changes are only available for email/password accounts.');
    }

    const trimmedCurrentPassword = currentPassword.trim();
    const trimmedNewPassword = newPassword.trim();

    if (!trimmedCurrentPassword) {
      throw new Error('Current password is required.');
    }
    if (trimmedNewPassword.length < 6) {
      throw new Error('New password must be at least 6 characters.');
    }

    const currentUser = this.requireCurrentUser();
    const email = currentUser.email;
    if (!email) {
      throw new Error('Current account is missing an email address.');
    }

    const credential = EmailAuthProvider.credential(email, trimmedCurrentPassword);
    await reauthenticateWithCredential(currentUser, credential);
    await updatePassword(currentUser, trimmedNewPassword);
  }

  async deleteAccount(payload?: { currentPassword?: string }): Promise<void> {
    if (this.isCurrentUserPasswordAuth()) {
      const currentPassword = payload?.currentPassword?.trim() ?? '';
      if (!currentPassword) {
        throw new Error('Current password is required to delete this account.');
      }

      const currentUser = this.requireCurrentUser();
      const email = currentUser.email;
      if (!email) {
        throw new Error('Current account is missing an email address.');
      }

      const credential = EmailAuthProvider.credential(email, currentPassword);
      await reauthenticateWithCredential(currentUser, credential);
    }

    const functions = this.requireFunctions();
    const callable = httpsCallable(functions, 'deleteUserAccount');
    await callable({});
    await this.logout();
  }

  async waitForInitialization(): Promise<void> {
    return this.initPromise;
  }

  /**
   * Draw a signed-in page with the last known profile while Firebase confirms
   * the session. Data requests wait for that confirmation inside the SDK. Only
   * the signed-in routes call this, so prerendered pages hydrate unchanged.
   */
  resumeCachedSession(): boolean {
    if (!this.isBrowser || this.initialized) return false;
    if (!this.user()) this.user.set(readCachedSession());
    return !!this.user();
  }

  async waitForAuthState(): Promise<void> {
    await this.waitForInitialization();

    if (this.user()) {
      return;
    }

    const currentUser = this.auth?.currentUser;
    if (currentUser?.emailVerified) {
      const profile = await this.withAuthOperationTimeout(
        this.loadSignedInUserProfile(currentUser),
        'Loading your account'
      );
      if (profile) {
        return;
      }
    }
  }

  private subscribeToUserProfile(uid: string): void {
    const db = this.requireDb();
    this.clearUserProfileSubscription();

    this.userProfileUnsubscribe = onSnapshot(
      doc(db, 'users', uid),
      (snapshot) => {
        if (!snapshot.exists()) {
          return;
        }

        const data = snapshot.data() as UserProfile;
        const profile: UserProfile = {
          ...data,
          id: uid,
          notificationSettings: this.getDefaultNotificationSettings(data)
        };
        this.user.set(profile);
        writeCachedSession(profile);
      },
      (error) => {
        console.error('Failed to sync user profile', error);
      }
    );
  }

  private clearUserProfileSubscription(): void {
    this.userProfileUnsubscribe?.();
    this.userProfileUnsubscribe = null;
  }

  private registerLastSeenTracking(): void {
    if (!this.isBrowser) {
      return;
    }

    globalThis.document.addEventListener('visibilitychange', this.handleVisibilityChange);
    globalThis.addEventListener('focus', this.handleWindowFocus);
  }

  private readonly handleVisibilityChange = () => {
    if (!this.isBrowser || globalThis.document.visibilityState !== 'visible') {
      return;
    }

    const currentUser = this.auth?.currentUser;
    if (!currentUser?.emailVerified) {
      return;
    }

    void this.syncLastSeenAt(currentUser.uid);
  };

  private readonly handleWindowFocus = () => {
    const currentUser = this.auth?.currentUser;
    if (!currentUser?.emailVerified) {
      return;
    }

    void this.syncLastSeenAt(currentUser.uid);
  };

  private async syncLastSeenAt(uid: string, force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.lastSeenWriteAt < LAST_SEEN_UPDATE_INTERVAL_MS) {
      return;
    }

    if (this.lastSeenUpdateInFlight) {
      return;
    }

    this.lastSeenUpdateInFlight = true;

    try {
      const db = this.requireDb();
      await setDoc(
        doc(db, 'users', uid),
        {
          lastSeenAt: serverTimestamp()
        },
        { merge: true }
      );
      this.lastSeenWriteAt = now;
    } catch (error) {
      console.error('Failed to sync last seen timestamp', error);
    } finally {
      this.lastSeenUpdateInFlight = false;
    }
  }

  private async sendWelcomeEmailIfNeeded(): Promise<void> {
    const functions = this.requireFunctions();
    try {
      const callable = httpsCallable(functions, 'sendWelcomeEmail');
      await callable({});
    } catch (error) {
      console.error('Failed to send welcome email', error);
    }
  }

  private requireAuth(): Auth {
    if (!this.auth) {
      const error: any = new Error('Authentication is only available in the browser.');
      error.code = 'auth/not-available-in-this-environment';
      throw error;
    }

    return this.auth;
  }

  private requireDb(): Firestore {
    if (!this.db) {
      const error: any = new Error('Database access is only available in the browser.');
      error.code = 'firestore/not-available-in-this-environment';
      throw error;
    }

    return this.db;
  }

  private requireFunctions(): ReturnType<typeof getFunctions> {
    if (!this.functions) {
      const error: any = new Error('Cloud functions are only available in the browser.');
      error.code = 'functions/not-available-in-this-environment';
      throw error;
    }

    return this.functions;
  }

  private requireCurrentUser(): NonNullable<Auth['currentUser']> {
    const auth = this.requireAuth();
    const currentUser = auth.currentUser;
    if (!currentUser) {
      const error: any = new Error('No signed-in user.');
      error.code = 'auth/no-current-user';
      throw error;
    }
    return currentUser;
  }

  private async withPopupTimeout<T>(promise: Promise<T>, providerName: string): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(
          new Error(
            `${providerName} sign-in did not complete. Confirm the provider is configured in Firebase Authentication and try again.`
          )
        );
      }, 20000);
    });

    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  private async withAuthOperationTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        reject(new Error(`${label} took too long. Please refresh and try again.`));
      }, 20000);
    });

    try {
      return await Promise.race([promise, timeout]);
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }
}
