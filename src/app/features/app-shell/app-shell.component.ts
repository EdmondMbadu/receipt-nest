import { Component, ElementRef, OnDestroy, ViewChild, computed, effect, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, NavigationEnd, Router, RouterLink, RouterLinkActive, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs/operators';
import { getFunctions, httpsCallable } from 'firebase/functions';
import { toSignal } from '@angular/core/rxjs-interop';

import { AuthService } from '../../services/auth.service';
import { ThemeService } from '../../services/theme.service';
import { AiInsightsService } from '../../services/ai-insights.service';
import { ShareService } from '../../services/share.service';
import { ReceiptUploadsService } from '../../services/receipt-uploads.service';
import { NotificationSettings } from '../../models/user.model';
import { getEffectiveSubscriptionPlan } from '../../utils/subscription.utils';
import { AccountMenuComponent } from '../../components/account-menu/account-menu.component';
import { UploadActivityComponent } from '../../components/upload-activity/upload-activity.component';
import { SwipeDismissDirective } from '../../utils/swipe-dismiss.directive';
import { app } from '../../../../environments/environments';

interface MenuItem { label: string; icon: string; action: () => void | Promise<void>; danger?: boolean; }

const MENU_ICONS = {
  plan: 'M13 3L4.5 13.5H12L11 21l8.5-10.5H12z',
  settings: 'M4 7h9m5 0h2M4 17h2m5 0h9M15.5 9.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM8.5 19.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z',
  help: 'M12 21a9 9 0 100-18 9 9 0 000 18zM9.6 9.3a2.5 2.5 0 014.85.8c0 1.7-2.45 2.1-2.45 3.6M12 16.7h.01',
  feedback: 'M4 5h16v11H9l-5 4zM8 9h8M8 12h5',
  billing: 'M3 6.5h18v11H3zM3 10.5h18M7 14.5h3',
  admin: 'M12 3.5l7.5 3.3v5.2c0 4.3-3 7.4-7.5 8.5-4.5-1.1-7.5-4.2-7.5-8.5V6.8z',
  logout: 'M14.5 8V5.5A1.5 1.5 0 0013 4H6.5A1.5 1.5 0 005 5.5v13A1.5 1.5 0 006.5 20H13a1.5 1.5 0 001.5-1.5V16M10 12h10m0 0l-3-3m3 3l-3 3'
};

@Component({
  selector: 'app-shell',
  standalone: true,
  imports: [
    CommonModule, RouterOutlet, RouterLink, RouterLinkActive, AccountMenuComponent,
    UploadActivityComponent, SwipeDismissDirective
  ],
  templateUrl: './app-shell.component.html',
  styleUrl: './app-shell.component.css'
})
export class AppShellComponent implements OnDestroy {
  private readonly desktopSidebarStorageKey = 'appShellDesktopSidebarExpanded';
  private readonly deleteKeyword = 'DELETE';
  private readonly auth = inject(AuthService);
  private readonly theme = inject(ThemeService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly aiService = inject(AiInsightsService);
  private readonly shareService = inject(ShareService);
  readonly uploads = inject(ReceiptUploadsService);

  readonly user = this.auth.user;
  readonly isDarkMode = this.theme.isDarkMode;
  readonly sidebarOpen = signal(false);
  readonly desktopSidebarExpanded = signal(true);
  readonly historyExpanded = signal(true);
  readonly activeChatId = this.aiService.activeChatId;
  readonly chatHistory = this.aiService.chatHistory;
  readonly historyLoading = this.aiService.historyLoading;
  readonly historyLoadingMore = this.aiService.historyLoadingMore;
  readonly historyHasMore = this.aiService.historyHasMore;
  readonly chatActionsModalOpen = signal(false);
  readonly chatActionsChatId = signal<string | null>(null);
  readonly chatActionsChatTitle = signal('');
  readonly deleteConfirmChatId = signal<string | null>(null);
  readonly deleteConfirmChatTitle = signal<string>('');
  readonly shareModalOpen = signal(false);
  readonly shareSourceChatId = signal<string | null>(null);
  readonly shareSourceChatTitle = signal<string>('');
  readonly shareLink = signal<string | null>(null);
  readonly shareError = signal<string | null>(null);
  readonly shareCopied = signal(false);
  readonly shareLoading = signal(false);
  readonly visibleChatHistory = computed(() =>
    this.chatHistory().filter((chat) => chat.id !== '_telegram')
  );
  readonly settingsDropUpOpen = signal(false);
  readonly settingsModalOpen = signal(false);
  readonly settingsActiveTab = signal<'general' | 'account' | 'notifications'>('general');
  readonly settingsFirstName = signal('');
  readonly settingsLastName = signal('');
  readonly settingsEmail = signal('');
  readonly settingsSaving = signal(false);
  readonly settingsError = signal<string | null>(null);
  readonly settingsSuccess = signal<string | null>(null);
  readonly notificationsReceiptProcessing = signal(true);
  readonly notificationsProductUpdates = signal(false);
  readonly notificationsSecurityAlerts = signal(true);
  readonly notificationsWeeklySummaryEmails = signal(true);
  readonly notificationsOnboardingEmails = signal(true);
  readonly notificationsMonthlySummaryEmails = signal(true);
  readonly notificationsWeeklySummaryPush = signal(true);
  readonly notificationsMonthlySummaryPush = signal(true);
  readonly notificationsSaving = signal(false);
  readonly notificationsError = signal<string | null>(null);
  readonly notificationsSuccess = signal<string | null>(null);
  readonly usesPasswordAuth = signal(false);
  readonly passwordCurrent = signal('');
  readonly passwordNext = signal('');
  readonly passwordConfirm = signal('');
  readonly passwordSaving = signal(false);
  readonly passwordError = signal<string | null>(null);
  readonly passwordSuccess = signal<string | null>(null);
  readonly showDeleteConfirmation = signal(false);
  readonly deleteConfirmText = signal('');
  readonly deleteAccountPassword = signal('');
  readonly deleteAccountPending = signal(false);
  readonly deleteAccountError = signal<string | null>(null);
  readonly canConfirmDelete = computed(() => {
    const matchesKeyword = this.deleteConfirmText().trim().toUpperCase() === this.deleteKeyword;
    const hasPassword = !this.usesPasswordAuth() || this.deleteAccountPassword().trim().length > 0;
    return matchesKeyword && hasPassword && !this.deleteAccountPending();
  });
  @ViewChild('deleteConfirmCard') private deleteConfirmCardRef?: ElementRef<HTMLElement>;
  @ViewChild('deleteConfirmInput') private deleteConfirmInputRef?: ElementRef<HTMLInputElement>;

  private readonly currentUrl = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
      map((event) => event.urlAfterRedirects)
    ),
    { initialValue: this.router.url }
  );
  private readonly settingsQueryParams = toSignal(this.route.queryParamMap, {
    initialValue: this.route.snapshot.queryParamMap
  });
  readonly isInsightsRoute = computed(() => this.currentUrl().startsWith('/app/insights'));
  readonly isHelpRoute = computed(() => this.currentUrl().split(/[?#]/)[0] === '/app/help');

  /** The same three destinations, in the same order, as the native app. */
  readonly tabs = [
    { path: '/app', label: 'Home', icon: 'M4 10.7L12 4l8 6.7V19a1 1 0 01-1 1h-4.5v-5.5h-5V20H5a1 1 0 01-1-1z' },
    { path: '/app/insights', label: 'Insights', icon: 'M5 20v-7M12 20V4M19 20v-10' },
    { path: '/app/folders', label: 'Collections', icon: 'M12 4l8.5 4.5L12 13 3.5 8.5zM4.5 12.5L12 16.5l7.5-4M4.5 16.2L12 20.2l7.5-4' }
  ];
  readonly activeTab = computed(() => {
    const path = this.currentUrl().split(/[?#]/)[0];
    if (path.startsWith('/app/insights')) return '/app/insights';
    if (path.startsWith('/app/folders') || path.startsWith('/app/categories')) return '/app/folders';
    return path === '/app' ? '/app' : '';
  });
  /** The tabs step aside while the on-screen keyboard is up, as they do in the native app. */
  readonly keyboardOpen = signal(false);
  private readonly viewport = typeof window === 'undefined' ? null : window.visualViewport;
  private readonly followViewport = () => {
    if (!this.viewport) return;
    const typing = ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName ?? '');
    this.keyboardOpen.set(typing && window.innerHeight - this.viewport.height * this.viewport.scale > 150);
    const root = document.documentElement.style;
    root.setProperty('--visible-height', `${Math.round(this.viewport.height)}px`);
    root.setProperty('--visible-top', `${Math.round(this.viewport.offsetTop)}px`);
  };

  readonly menuItems = computed<MenuItem[]>(() => {
    const profile = this.user();
    const items: MenuItem[] = [
      { label: this.isFreePlan() ? 'Upgrade' : 'Plan', icon: MENU_ICONS.plan, action: () => this.navigateToPricing() },
      { label: 'Settings', icon: MENU_ICONS.settings, action: () => this.openSettingsModal('general') },
      { label: 'Help & getting started', icon: MENU_ICONS.help, action: () => { void this.router.navigate(['/app/help']); } },
      { label: 'Feedback', icon: MENU_ICONS.feedback, action: () => this.navigateToFeedback() }
    ];
    if (profile?.stripeCustomerId) items.push({ label: 'Manage billing', icon: MENU_ICONS.billing, action: () => this.openBilling() });
    if (profile?.role === 'admin') items.push({ label: 'Admin', icon: MENU_ICONS.admin, action: () => { void this.router.navigate(['/app/admin']); } });
    items.push({ label: 'Log out', icon: MENU_ICONS.logout, action: () => this.logout(), danger: true });
    return items;
  });

  readonly isFreePlan = computed(() => {
    const profile = this.user();
    return getEffectiveSubscriptionPlan(profile) === 'free';
  });

  readonly displayName = computed(() => {
    const profile = this.user();
    if (!profile) return 'Account';
    const name = `${profile.firstName} ${profile.lastName}`.trim();
    return name || profile.email || 'Account';
  });

  readonly userInitials = computed(() => {
    const profile = this.user();
    if (!profile) return '?';
    const initials = `${profile.firstName?.[0] ?? ''}${profile.lastName?.[0] ?? ''}`.trim().toUpperCase();
    if (initials) return initials;
    return profile.email?.[0]?.toUpperCase() || '?';
  });

  constructor() {
    this.viewport?.addEventListener('resize', this.followViewport);
    this.viewport?.addEventListener('scroll', this.followViewport);
    this.followViewport();

    if (typeof localStorage === 'undefined') {
      return;
    }

    const stored = localStorage.getItem(this.desktopSidebarStorageKey);
    if (stored === '0') {
      this.desktopSidebarExpanded.set(false);
    } else {
      this.desktopSidebarExpanded.set(true);
    }
  }

  private readonly loadInsightsSidebarHistory = effect(() => {
    if (!this.isInsightsRoute()) return;
    this.aiService.initializeChatState(5);
  });

  private readonly syncAuthProviderState = effect(() => {
    this.user();
    this.usesPasswordAuth.set(this.auth.isCurrentUserPasswordAuth());
  });

  private readonly handleSettingsDeepLink = effect(() => {
    const queryParamMap = this.settingsQueryParams();
    const settingsParam = queryParamMap.get('settings');
    const summaryEmailsParam = queryParamMap.get('summaryEmails');
    const hasDeepLink = settingsParam === 'notifications' || summaryEmailsParam === '1';

    if (!hasDeepLink || !this.user()) {
      return;
    }

    this.openSettingsModal('notifications');
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        settings: null,
        summaryEmails: null
      },
      queryParamsHandling: 'merge',
      replaceUrl: true
    });
  });

  ngOnDestroy(): void {
    this.viewport?.removeEventListener('resize', this.followViewport);
    this.viewport?.removeEventListener('scroll', this.followViewport);
  }

  /** Tapping the current tab returns to the top of it. */
  selectTab(path: string, event: Event): void {
    if (this.currentUrl().split(/[?#]/)[0] !== path) return;
    event.preventDefault();
    this.scrollToTop();
  }

  scrollToTop(): void {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  chooseMenuItem(item: MenuItem): void {
    this.closeSidebar();
    void item.action();
  }

  private async openBilling(): Promise<void> {
    try {
      const response = await httpsCallable<unknown, { url: string }>(getFunctions(app), 'createPortalSession')({});
      window.location.assign(response.data.url);
    } catch {
      this.navigateToPricing();
    }
  }

  closeSidebar(): void {
    this.sidebarOpen.set(false);
    this.settingsDropUpOpen.set(false);
  }

  toggleSidebar(): void {
    this.sidebarOpen.update((open) => !open);
  }

  toggleDesktopSidebar(): void {
    const next = !this.desktopSidebarExpanded();
    this.desktopSidebarExpanded.set(next);

    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(this.desktopSidebarStorageKey, next ? '1' : '0');
    }
  }

  toggleHistoryExpanded(): void {
    this.historyExpanded.update((expanded) => !expanded);
  }

  toggleSettingsDropUp(): void {
    this.settingsDropUpOpen.update((open) => !open);
  }

  closeSettingsDropUp(): void {
    this.settingsDropUpOpen.set(false);
  }

  navigateToPricing(): void {
    this.settingsDropUpOpen.set(false);
    this.closeSidebar();
    this.router.navigate(['/app/pricing']);
  }

  navigateToFeedback(): void {
    this.settingsDropUpOpen.set(false);
    this.closeSettingsModal();
    this.closeSidebar();
    void this.router.navigate(['/feedback']);
  }

  toggleTheme(): void {
    this.theme.toggleTheme();
  }

  openSettingsModal(tab: 'general' | 'account' | 'notifications' = 'general'): void {
    this.settingsDropUpOpen.set(false);
    const profile = this.user();
    const defaults = this.auth.getDefaultNotificationSettings(profile);

    this.settingsFirstName.set(profile?.firstName ?? '');
    this.settingsLastName.set(profile?.lastName ?? '');
    this.settingsEmail.set(profile?.email ?? '');
    this.notificationsReceiptProcessing.set(defaults.receiptProcessing);
    this.notificationsProductUpdates.set(defaults.productUpdates);
    this.notificationsSecurityAlerts.set(defaults.securityAlerts);
    this.notificationsWeeklySummaryEmails.set(defaults.weeklySummaryEmails);
    this.notificationsOnboardingEmails.set(defaults.onboardingEmails ?? true);
    this.notificationsMonthlySummaryEmails.set(defaults.monthlySummaryEmails);
    this.notificationsWeeklySummaryPush.set(defaults.weeklySummaryPush);
    this.notificationsMonthlySummaryPush.set(defaults.monthlySummaryPush);

    this.settingsActiveTab.set(tab);
    this.settingsModalOpen.set(true);
    this.resetSettingsAlerts();
    this.resetPasswordState();
    this.resetDeleteState();
  }

  closeSettingsModal(): void {
    this.settingsModalOpen.set(false);
    this.showDeleteConfirmation.set(false);
  }

  setSettingsTab(tab: 'general' | 'account' | 'notifications'): void {
    this.settingsActiveTab.set(tab);
    this.settingsError.set(null);
    this.settingsSuccess.set(null);
    this.notificationsError.set(null);
    this.notificationsSuccess.set(null);
    this.passwordError.set(null);
    this.passwordSuccess.set(null);
  }

  async saveProfileSettings(): Promise<void> {
    this.settingsSaving.set(true);
    this.settingsError.set(null);
    this.settingsSuccess.set(null);

    try {
      await this.auth.updateProfileInfo({
        firstName: this.settingsFirstName(),
        lastName: this.settingsLastName()
      });
      this.settingsSuccess.set('Profile saved.');
    } catch (error) {
      this.settingsError.set(this.getErrorMessage(error, 'Unable to save profile details.'));
    } finally {
      this.settingsSaving.set(false);
    }
  }

  async saveNotificationSettings(): Promise<void> {
    this.notificationsSaving.set(true);
    this.notificationsError.set(null);
    this.notificationsSuccess.set(null);

    const settings: NotificationSettings = {
      onboardingEmails: this.notificationsOnboardingEmails(),
      receiptProcessing: this.notificationsReceiptProcessing(),
      productUpdates: this.notificationsProductUpdates(),
      securityAlerts: this.notificationsSecurityAlerts(),
      weeklySummaryEmails: this.notificationsWeeklySummaryEmails(),
      monthlySummaryEmails: this.notificationsMonthlySummaryEmails(),
      weeklySummaryPush: this.notificationsWeeklySummaryPush(),
      monthlySummaryPush: this.notificationsMonthlySummaryPush()
    };

    try {
      await this.auth.updateNotificationSettings(settings);
      this.notificationsSuccess.set('Notification settings updated.');
    } catch (error) {
      this.notificationsError.set(this.getErrorMessage(error, 'Unable to update notification settings.'));
    } finally {
      this.notificationsSaving.set(false);
    }
  }

  async updatePassword(): Promise<void> {
    this.passwordError.set(null);
    this.passwordSuccess.set(null);

    if (!this.usesPasswordAuth()) {
      this.passwordError.set('Password updates are only available for email/password accounts.');
      return;
    }

    const newPassword = this.passwordNext().trim();
    const confirmPassword = this.passwordConfirm().trim();
    if (newPassword.length < 6) {
      this.passwordError.set('New password must be at least 6 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      this.passwordError.set('New password and confirmation do not match.');
      return;
    }

    this.passwordSaving.set(true);
    try {
      await this.auth.changePassword(this.passwordCurrent(), newPassword);
      this.passwordCurrent.set('');
      this.passwordNext.set('');
      this.passwordConfirm.set('');
      this.passwordSuccess.set('Password changed successfully.');
    } catch (error) {
      this.passwordError.set(this.getErrorMessage(error, 'Unable to change password.'));
    } finally {
      this.passwordSaving.set(false);
    }
  }

  openDeleteConfirmation(): void {
    this.showDeleteConfirmation.set(true);
    this.deleteConfirmText.set('');
    this.deleteAccountPassword.set('');
    this.deleteAccountError.set(null);
    this.scrollToDeleteConfirmation();
  }

  closeDeleteConfirmation(): void {
    this.showDeleteConfirmation.set(false);
    this.deleteConfirmText.set('');
    this.deleteAccountPassword.set('');
    this.deleteAccountError.set(null);
  }

  async deleteAccount(): Promise<void> {
    if (!this.canConfirmDelete()) {
      return;
    }

    if (typeof window !== 'undefined') {
      const confirmed = window.confirm(
        'Are you absolutely sure you want to permanently delete your account and all associated data? This cannot be undone.'
      );
      if (!confirmed) {
        return;
      }
    }

    this.deleteAccountPending.set(true);
    this.deleteAccountError.set(null);

    try {
      await this.auth.deleteAccount({
        currentPassword: this.deleteAccountPassword()
      });
      this.clearClientDeletionArtifacts();
      this.closeSettingsModal();
      await this.router.navigate(['/goodbye']);
    } catch (error) {
      this.deleteAccountError.set(this.getErrorMessage(error, 'Unable to delete account right now.'));
    } finally {
      this.deleteAccountPending.set(false);
    }
  }

  async logout(): Promise<void> {
    this.settingsDropUpOpen.set(false);
    await this.auth.logout();
    await this.router.navigate(['/login']);
  }

  async openHistoryChat(chatId: string): Promise<void> {
    if (!this.isInsightsRoute()) {
      await this.router.navigate(['/app/insights']);
    }
    await this.aiService.openChat(chatId, true);
    this.closeSidebar();
  }

  openChatActionsModal(event: MouseEvent, chatId: string, title: string): void {
    event.stopPropagation();
    this.chatActionsModalOpen.set(true);
    this.chatActionsChatId.set(chatId);
    this.chatActionsChatTitle.set(title);
  }

  closeChatActionsModal(): void {
    this.chatActionsModalOpen.set(false);
    this.chatActionsChatId.set(null);
    this.chatActionsChatTitle.set('');
  }

  openDeleteChatModal(chatId: string, title: string): void {
    this.closeChatActionsModal();
    this.deleteConfirmChatId.set(chatId);
    this.deleteConfirmChatTitle.set(title);
  }

  closeDeleteChatModal(): void {
    this.deleteConfirmChatId.set(null);
    this.deleteConfirmChatTitle.set('');
  }

  async confirmDeleteChat(): Promise<void> {
    const chatId = this.deleteConfirmChatId();
    if (!chatId) {
      return;
    }

    await this.aiService.deleteChat(chatId);
    this.closeDeleteChatModal();
  }

  async openShareChatModal(chatId: string, title: string): Promise<void> {
    this.closeChatActionsModal();
    this.shareModalOpen.set(true);
    this.shareSourceChatId.set(chatId);
    this.shareSourceChatTitle.set(title);
    this.shareError.set(null);
    this.shareCopied.set(false);
    this.shareLink.set(null);
    this.shareLoading.set(true);

    try {
      const share = await this.shareService.createChatShare(chatId);
      this.shareLink.set(this.buildShareUrl(share.id));
    } catch (error: any) {
      const message = error?.message || 'Unable to create share link right now.';
      this.shareError.set(message);
    } finally {
      this.shareLoading.set(false);
    }
  }

  closeShareChatModal(): void {
    this.shareModalOpen.set(false);
    this.shareSourceChatId.set(null);
    this.shareSourceChatTitle.set('');
    this.shareLink.set(null);
    this.shareError.set(null);
    this.shareCopied.set(false);
    this.shareLoading.set(false);
  }

  async copyShareLink(): Promise<void> {
    const link = this.shareLink();
    if (!link) {
      return;
    }

    try {
      if (navigator?.clipboard?.writeText) {
        await navigator.clipboard.writeText(link);
      } else {
        const textarea = document.createElement('textarea');
        textarea.value = link;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.focus();
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }
      this.shareCopied.set(true);
      setTimeout(() => this.shareCopied.set(false), 2500);
    } catch (error) {
      this.shareError.set('Unable to copy link. Please copy it manually.');
    }
  }

  async loadMoreHistory(): Promise<void> {
    await this.aiService.loadMoreHistory(10);
  }

  onHistoryScroll(event: Event): void {
    const element = event.target as HTMLElement;
    const threshold = 80;
    const reachedBottom = element.scrollTop + element.clientHeight >= element.scrollHeight - threshold;
    if (reachedBottom && this.historyHasMore() && !this.historyLoadingMore()) {
      this.loadMoreHistory();
    }
  }

  formatHistoryDate(date: Date): string {
    return new Intl.DateTimeFormat('en-US', {
      month: 'short',
      day: 'numeric'
    }).format(date);
  }

  private buildShareUrl(shareId: string): string {
    if (typeof window !== 'undefined') {
      return `${window.location.origin}/share/${shareId}`;
    }
    return `/share/${shareId}`;
  }

  private resetSettingsAlerts(): void {
    this.settingsError.set(null);
    this.settingsSuccess.set(null);
    this.notificationsError.set(null);
    this.notificationsSuccess.set(null);
  }

  private resetPasswordState(): void {
    this.passwordCurrent.set('');
    this.passwordNext.set('');
    this.passwordConfirm.set('');
    this.passwordError.set(null);
    this.passwordSuccess.set(null);
    this.passwordSaving.set(false);
  }

  private resetDeleteState(): void {
    this.showDeleteConfirmation.set(false);
    this.deleteConfirmText.set('');
    this.deleteAccountPassword.set('');
    this.deleteAccountPending.set(false);
    this.deleteAccountError.set(null);
  }

  private getErrorMessage(error: unknown, fallback: string): string {
    const code = String((error as { code?: unknown })?.code ?? '');
    if (code.includes('wrong-password') || code.includes('invalid-credential')) {
      return 'Current password is incorrect.';
    }
    if (code.includes('too-many-requests')) {
      return 'Too many attempts. Please wait a moment and try again.';
    }

    const message = (error as { message?: unknown })?.message;
    if (typeof message === 'string' && message.trim()) {
      return message;
    }
    return fallback;
  }

  private clearClientDeletionArtifacts(): void {
    if (typeof localStorage === 'undefined') {
      return;
    }
    localStorage.removeItem('aiInsightsActiveChatId');
  }

  private scrollToDeleteConfirmation(): void {
    setTimeout(() => {
      this.deleteConfirmCardRef?.nativeElement.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest'
      });
      this.deleteConfirmInputRef?.nativeElement.focus();
    }, 80);
  }
}
