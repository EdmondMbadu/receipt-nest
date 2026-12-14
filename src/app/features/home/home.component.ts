import { AfterViewInit, Component, ElementRef, HostListener, OnDestroy, OnInit, ViewChild, computed, inject, signal, effect } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { getFunctions, httpsCallable } from 'firebase/functions';

import { AuthService } from '../../services/auth.service';
import { ThemeService } from '../../services/theme.service';
import { ReceiptService } from '../../services/receipt.service';
import { PdfThumbnailService } from '../../services/pdf-thumbnail.service';
import { ShareService } from '../../services/share.service';
import { GettingStartedService } from '../../services/getting-started.service';
import { ReceiptTourService } from '../../services/receipt-tour.service';
import { OnboardingComponent } from '../../components/onboarding/onboarding.component';
import { takeFirstReceiptEntry } from '../../utils/first-receipt-entry';
import { shouldIntroduceGuide, canResumeGuide, trackReceiptDownload } from '../../utils/getting-started';
import { UploadComponent } from '../../components/upload/upload.component';
import { Receipt, ReceiptStatus, receiptPreviewPath } from '../../models/receipt.model';
import { DEFAULT_CATEGORIES, getCategoryById, Category } from '../../models/category.model';
import { app } from '../../../../environments/environments';
import { getEffectiveSubscriptionPlan } from '../../utils/subscription.utils';

// Interface for grouped receipts by month
interface MonthGroup {
  year: number;
  month: number;
  label: string;
  receipts: Receipt[];
}

type GraphViewMode = 'daily' | 'histogram' | 'pie';
type HistogramRange = 'this-year' | '5y' | 'all';
type SpendingTimeRange = '1d' | '1w' | '1m' | '3m' | '1y' | 'all';
type MonthPickerSource = 'card' | 'graph';

interface TimeRangeDayPoint {
  day: number;
  amount: number;
  cumulative: number;
  month: number;
  year: number;
  date: Date;
}

interface TimeRangeChartPoint extends TimeRangeDayPoint {
  x: number;
  y: number;
}

interface TimeRangeAxisLabel {
  key: string;
  label: string;
  position: number;
}

const SPENDING_TIME_RANGES: { key: SpendingTimeRange; label: string }[] = [
  { key: '1d', label: '1D' },
  { key: '1w', label: '1W' },
  { key: '1m', label: '1M' },
  { key: '3m', label: '3M' },
  { key: '1y', label: '1Y' },
  { key: 'all', label: 'All' },
];

interface HistogramMonthPoint {
  monthKey: string;
  month: number;
  year: number;
  label: string;
  fullLabel: string;
  amount: number;
}

interface HistogramYAxisTick {
  key: string;
  label: string;
  position: number;
}

interface CategoryPieSlice {
  id: string;
  name: string;
  icon: string;
  color: string;
  total: number;
  percentage: number;
  receiptCount: number;
  merchantCount: number;
  topMerchant: string;
  path: string;
  labelX: number;
  labelY: number;
  midAngle: number;
}

@Component({
  selector: 'app-home',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterLink, UploadComponent, OnboardingComponent],
  templateUrl: './home.component.html',
  styleUrl: './home.component.css'
})
export class HomeComponent implements OnInit, OnDestroy, AfterViewInit {
  private pdfLibPromise: Promise<typeof import('pdf-lib')> | null = null;
  private readonly authService = inject(AuthService);
  private readonly router = inject(Router);
  private readonly theme = inject(ThemeService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  readonly receiptService = inject(ReceiptService);
  private readonly pdfThumbnailService = inject(PdfThumbnailService);
  private readonly shareService = inject(ShareService);
  private readonly functions = getFunctions(app);

  readonly onboarding = inject(GettingStartedService);
  readonly tour = inject(ReceiptTourService);
  private readonly route = inject(ActivatedRoute);
  private guideInitialized = false;
  private revealedTourReceipt = '';
  private readonly initializeGuide = effect(() => {
    if (!this.onboarding.ready() || this.guideInitialized) return;
    this.guideInitialized = true;
    if (this.tour.preview() || this.tour.mode() !== 'hidden') return;
    const count = this.onboarding.receiptCount();
    const progress = this.onboarding.progress();
    if (shouldIntroduceGuide(count, progress)) this.tour.introduce();
    else if (canResumeGuide(count, progress)) this.tour.mode.set('resume');
  });
  private readonly synchronizeGuide = effect(() => {
    const progress = this.user()?.gettingStarted;
    if (progress && (!this.onboarding.progress() || progress.updatedAt > this.onboarding.progress()!.updatedAt)) {
      this.onboarding.progress.set(progress);
      if (!this.tour.preview() && ['completed', 'dismissed'].includes(progress.status) && ['intro', 'resume'].includes(this.tour.mode())) this.tour.mode.set('hidden');
    }
  });
  private readonly observeTourReceipt = effect(() => {
    const receipts = this.receipts();
    this.tour.availableReceiptId.set(receipts[0]?.id ?? null);
    if (!this.tour.active()) return;
    const receipt = receipts.find(r => r.id === this.tour.receiptId());
    if (receipt) {
      this.tour.updateReceipt(receipt.status);
      const date = this.resolveReceiptDate(receipt);
      const key = receipt.id + ':' + date?.toISOString();
      if (date && key !== this.revealedTourReceipt) {
        this.revealedTourReceipt = key;
        this.receiptService.selectedYear.set(date.getFullYear());
        this.receiptService.selectedMonth.set(date.getMonth());
      }
    }
  });

  readonly user = this.authService.user;
  readonly isDarkMode = this.theme.isDarkMode;
  readonly menuOpen = signal(false);
  readonly showUploadModal = signal(false);
  readonly showMonthPickerCard = signal(false);
  readonly showMonthPickerGraph = signal(false);
  readonly searchQuery = signal('');
  readonly searchFocused = signal(false);
  readonly showAllReceipts = signal(false);
  readonly hoveredDay = signal<TimeRangeDayPoint | null>(null);
  readonly selectedDay = signal<{ day: number; month: number; year: number } | null>(null);
  readonly graphViewMode = signal<GraphViewMode>('daily');
  readonly histogramRange = signal<HistogramRange>('this-year');
  readonly spendingTimeRange = signal<SpendingTimeRange>('1m');
  readonly spendingTimeRanges = SPENDING_TIME_RANGES;
  readonly hoveredHistogramMonth = signal<HistogramMonthPoint | null>(null);
  readonly hoveredPieCategory = signal<CategoryPieSlice | null>(null);
  readonly showShareModal = signal(false);
  readonly shareIncludeName = signal(true);
  readonly shareIncludeEmail = signal(true);
  readonly shareOwnerName = signal('');
  readonly shareOwnerEmail = signal('');
  readonly isCreatingShareLink = signal(false);
  readonly shareLink = signal<string | null>(null);
  readonly shareError = signal<string | null>(null);
  readonly shareCopied = signal(false);
  readonly downloadingMonthKey = signal<string | null>(null);
  readonly monthDownloadError = signal<{ key: string; message: string } | null>(null);
  readonly downloadingCsvKey = signal<string | null>(null);
  readonly monthCsvError = signal<{ key: string; message: string } | null>(null);
  readonly downloadMenuOpenKey = signal<string | null>(null);
  readonly billingPortalError = signal<string | null>(null);
  readonly billingPortalLoading = signal(false);
  readonly forwardingAddress = signal<string | null>(null);
  readonly forwardingFallbackAddresses = signal<string[]>([]);
  readonly forwardingAddressLoading = signal(false);
  readonly forwardingAddressError = signal<string | null>(null);
  readonly forwardingAddressCopied = signal(false);
  readonly showDesktopFab = signal(false);

  private shouldRefreshStoredForwardingAddress(address: string | null | undefined): boolean {
    const normalized = (address ?? '').trim().toLowerCase();
    if (!normalized) {
      return true;
    }

    const [localPart] = normalized.split('@');
    return /^user\.[a-z0-9]{8}$/.test(localPart) || /^(r-)?[a-f0-9]{20}$/.test(localPart);
  }

  @ViewChild('addReceiptButton') addReceiptButton?: ElementRef<HTMLElement>;
  private addReceiptObserver?: IntersectionObserver;

  // Expose Math for template
  readonly Math = Math;

  // Gallery view state
  readonly visibleMonthCount = signal(2); // Start with 2 months
  readonly imageUrls = signal<Record<string, string>>({}); // Cache for image URLs
  readonly loadingImages = signal<Set<string>>(new Set());
  readonly isLoadingMore = signal(false);
  readonly hasMoreMonths = computed(() => {
    return this.visibleMonthCount() < this.receiptsGroupedByMonth().length;
  });

  // Receipts from service
  readonly receipts = this.receiptService.receipts;
  readonly isLoadingReceipts = this.receiptService.isLoading;
  readonly receiptCount = this.receiptService.receiptCount;
  readonly needsReviewCount = this.receiptService.needsReviewCount;

  readonly displayName = computed(() => {
    const profile = this.user();
    if (!profile) {
      return '';
    }

    const name = `${profile.firstName} ${profile.lastName}`.trim();
    return name || profile.email;
  });

  readonly isAdmin = computed(() => this.user()?.role === 'admin');
  readonly isPro = computed(() => getEffectiveSubscriptionPlan(this.user()) === 'pro');
  readonly hasBillingPortalAccess = computed(() => Boolean(this.user()?.stripeCustomerId));

  readonly userInitials = computed(() => {
    const profile = this.user();
    if (!profile) {
      return '?';
    }

    const initials = `${profile.firstName?.[0] ?? ''}${profile.lastName?.[0] ?? ''}`.trim().toUpperCase();
    if (initials) {
      return initials;
    }

    const emailInitial = profile.email?.[0];
    return emailInitial ? emailInitial.toUpperCase() : '?';
  });

  // Month selection from service
  readonly selectedMonthSpend = this.receiptService.selectedMonthSpend;
  readonly selectedMonthLabel = this.receiptService.selectedMonthLabel;
  readonly selectedMonthReceipts = this.receiptService.selectedMonthReceipts;
  readonly isCurrentMonth = this.receiptService.isCurrentMonth;
  readonly monthOverMonthChange = this.receiptService.monthOverMonthChange;
  readonly selectedMonthInputValue = computed(() => {
    const month = String(this.receiptService.selectedMonth() + 1).padStart(2, '0');
    return `${this.receiptService.selectedYear()}-${month}`;
  });

  // Chart data from service
  readonly dailySpendingData = this.receiptService.dailySpendingData;
  readonly chartPathData = this.receiptService.chartPathData;
  readonly histogramMonthlyData = computed<HistogramMonthPoint[]>(() => {
    const timeRange = this.spendingTimeRange();
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const receipts = this.receipts();
    const selectedMonth = this.receiptService.selectedMonth();
    const selectedYear = this.receiptService.selectedYear();
    const endMonth = timeRange === '1m'
      ? new Date(selectedYear, selectedMonth, 1)
      : new Date(now.getFullYear(), now.getMonth(), 1);

    let rangeStart: Date;
    let rangeEnd: Date;
    switch (timeRange) {
      case '1d':
        rangeStart = today;
        rangeEnd = today;
        break;
      case '1w':
        rangeStart = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
        rangeEnd = today;
        break;
      case '1m': {
        rangeStart = new Date(selectedYear, selectedMonth, 1);
        const lastDay = new Date(selectedYear, selectedMonth + 1, 0);
        rangeEnd = lastDay;
        break;
      }
      case '3m':
        rangeStart = new Date(today.getFullYear(), today.getMonth() - 3, today.getDate());
        rangeEnd = today;
        break;
      case '1y':
        rangeStart = new Date(today.getFullYear() - 1, today.getMonth(), today.getDate());
        rangeEnd = today;
        break;
      case 'all':
        rangeStart = new Date(1900, 0, 1);
        rangeEnd = today;
        break;
    }

    const monthlyTotals = new Map<string, number>();
    let earliestMonth: Date | null = null;

    for (const receipt of receipts) {
      const amount = this.receiptService.getEffectiveAmount(receipt);
      if (amount === null) continue;

      const date = this.resolveReceiptDate(receipt);
      if (!date) continue;

      const receiptDay = new Date(date.getFullYear(), date.getMonth(), date.getDate());
      if (receiptDay < rangeStart || receiptDay > rangeEnd) continue;

      const monthDate = new Date(date.getFullYear(), date.getMonth(), 1);
      if (!earliestMonth || monthDate.getTime() < earliestMonth.getTime()) {
        earliestMonth = monthDate;
      }

      const key = this.getMonthKey(monthDate.getFullYear(), monthDate.getMonth());
      monthlyTotals.set(key, (monthlyTotals.get(key) ?? 0) + amount);
    }

    let startMonth: Date;
    switch (timeRange) {
      case '1d':
        startMonth = new Date(now.getFullYear(), now.getMonth(), 1);
        break;
      case '1w':
        startMonth = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), 1);
        break;
      case '1m':
        startMonth = new Date(selectedYear, selectedMonth, 1);
        break;
      case '3m':
        startMonth = new Date(rangeStart.getFullYear(), rangeStart.getMonth(), 1);
        break;
      case '1y':
        startMonth = new Date(now.getFullYear(), 0, 1);
        break;
      case 'all':
        startMonth = earliestMonth ?? endMonth;
        break;
    }

    if (startMonth.getTime() > endMonth.getTime()) {
      startMonth = new Date(endMonth.getFullYear(), endMonth.getMonth(), 1);
    }

    const showYear = timeRange === 'all' || timeRange === '1y';
    const data: HistogramMonthPoint[] = [];
    const cursor = new Date(startMonth.getFullYear(), startMonth.getMonth(), 1);

    while (cursor.getTime() <= endMonth.getTime()) {
      const year = cursor.getFullYear();
      const month = cursor.getMonth();
      const key = this.getMonthKey(year, month);
      const label = showYear
        ? cursor.toLocaleDateString('en-US', { month: 'short', year: '2-digit' })
        : cursor.toLocaleDateString('en-US', { month: 'short' });

      data.push({
        monthKey: key,
        month,
        year,
        label,
        fullLabel: cursor.toLocaleDateString('en-US', { month: 'long', year: 'numeric' }),
        amount: monthlyTotals.get(key) ?? 0
      });

      cursor.setMonth(cursor.getMonth() + 1);
    }

    return data;
  });
  readonly histogramMaxAmount = computed(() => {
    const values = this.histogramMonthlyData().map((item) => item.amount);
    return values.length ? Math.max(...values, 0) : 0;
  });
  readonly histogramTotalSpend = computed(() =>
    this.histogramMonthlyData().reduce((sum, item) => sum + item.amount, 0)
  );
  readonly histogramRangeLabel = computed(() => {
    switch (this.spendingTimeRange()) {
      case '1d': return 'Today';
      case '1w': return 'This week';
      case '1m': return this.selectedMonthLabel();
      case '3m': return 'Last 3 months';
      case '1y': return 'This year';
      case 'all': return 'All time';
    }
  });
  readonly histogramAxisLabels = computed(() => {
    const data = this.histogramMonthlyData();
    if (!data.length) {
      return [];
    }

    const indexes = Array.from(new Set([
      0,
      Math.floor((data.length - 1) * 0.25),
      Math.floor((data.length - 1) * 0.5),
      Math.floor((data.length - 1) * 0.75),
      data.length - 1
    ]));

    return indexes.map((index) => ({
      key: `${data[index].monthKey}-${index}`,
      label: data[index].label
    }));
  });
  readonly histogramYAxisTicks = computed<HistogramYAxisTick[]>(() => {
    const maxAmount = this.histogramMaxAmount();
    if (maxAmount <= 0) {
      return [{
        key: 'hist-y-0',
        label: this.formatCompactCurrency(0),
        position: 0
      }];
    }

    return [1, 0.75, 0.5, 0.25, 0].map((fraction, index) => ({
      key: `hist-y-${index}`,
      label: this.formatCompactCurrency(maxAmount * fraction),
      position: fraction * 100
    }));
  });

  readonly categoryPieSlices = computed<CategoryPieSlice[]>(() => {
    const { start, end } = this.getActiveSpendingRange();
    const groups = new Map<string, {
      total: number;
      receiptCount: number;
      category: Category;
      merchants: Map<string, number>;
    }>();

    for (const receipt of this.receipts()) {
      const amount = this.receiptService.getEffectiveAmount(receipt);
      const date = this.resolveReceiptDate(receipt);
      if (amount === null || amount <= 0 || !date) continue;

      const receiptDay = new Date(date.getFullYear(), date.getMonth(), date.getDate());
      if (receiptDay < start || receiptDay > end) continue;

      const categoryId = receipt.category?.id || 'other';
      const category = getCategoryById(categoryId) || DEFAULT_CATEGORIES.find(c => c.id === 'other')!;
      const merchant = receipt.merchant?.canonicalName
        || receipt.merchant?.rawName
        || receipt.extraction?.supplierName?.value
        || receipt.file?.originalName
        || 'Unknown merchant';

      const group = groups.get(category.id) ?? {
        total: 0,
        receiptCount: 0,
        category,
        merchants: new Map<string, number>()
      };

      group.total += amount;
      group.receiptCount += 1;
      group.merchants.set(merchant, (group.merchants.get(merchant) ?? 0) + amount);
      groups.set(category.id, group);
    }

    const total = Array.from(groups.values()).reduce((sum, group) => sum + group.total, 0);
    if (total <= 0) {
      return [];
    }

    const sorted = Array.from(groups.values()).sort((a, b) => b.total - a.total);
    let cursor = 0;
    const gap = sorted.length > 1 ? 1.3 : 0;

    return sorted.map((group) => {
      const sweep = (group.total / total) * 360;
      const startAngle = cursor + gap / 2;
      const endAngle = cursor + sweep - gap / 2;
      const safeEndAngle = Math.min(
        endAngle > startAngle ? endAngle : cursor + sweep,
        startAngle + 359.99
      );
      const midAngle = startAngle + (safeEndAngle - startAngle) / 2;
      const topMerchant = Array.from(group.merchants.entries())
        .sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'Unknown merchant';

      cursor += sweep;

      return {
        id: group.category.id,
        name: group.category.name,
        icon: group.category.icon,
        color: group.category.color,
        total: group.total,
        percentage: (group.total / total) * 100,
        receiptCount: group.receiptCount,
        merchantCount: group.merchants.size,
        topMerchant,
        path: this.buildDonutSegmentPath(startAngle, safeEndAngle),
        labelX: this.polarToPiePoint(midAngle, 111).x,
        labelY: this.polarToPiePoint(midAngle, 111).y,
        midAngle
      };
    });
  });

  readonly categoryPieTotal = computed(() =>
    this.categoryPieSlices().reduce((sum, slice) => sum + slice.total, 0)
  );

  readonly activePieCategory = computed(() => this.hoveredPieCategory());
  readonly activePieCategoryId = computed(() => this.activePieCategory()?.id ?? null);
  readonly activePieCategoryTotal = computed(() => this.activePieCategory()?.total ?? this.categoryPieTotal());
  readonly activePieCategoryIcon = computed(() => this.activePieCategory()?.icon ?? '$');
  readonly activePieCategoryName = computed(() => this.activePieCategory()?.name ?? 'Total spend');
  readonly activePieCategoryPercentage = computed(() => this.activePieCategory()?.percentage ?? 0);
  readonly activePieAccentColor = computed(() => this.activePieCategory()?.color ?? '#10b981');
  readonly categoryPieReceiptCount = computed(() =>
    this.categoryPieSlices().reduce((sum, slice) => sum + slice.receiptCount, 0)
  );
  readonly activePieCenterMetric = computed(() => {
    const active = this.activePieCategory();
    return active
      ? `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(active.percentage)}%`
      : this.formatCurrency(this.categoryPieTotal());
  });
  readonly activePieThirdMetricLabel = computed(() => this.activePieCategory() ? 'Share' : 'Categories');
  readonly activePieThirdMetricValue = computed(() => {
    const active = this.activePieCategory();
    return active
      ? `${new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(active.percentage)}%`
      : String(this.categoryPieSlices().length);
  });
  readonly activePieDetailLine = computed(() => {
    const active = this.activePieCategory();
    if (active) {
      return `Top merchant: ${active.topMerchant}`;
    }

    const largest = this.categoryPieSlices()[0];
    return largest ? `Largest category: ${largest.name} · ${this.formatCurrency(largest.total)}` : '';
  });
  readonly activePieSummaryEyebrow = computed(() =>
    this.activePieCategory() ? 'Selected category' : this.categoryPieRangeLabel()
  );
  readonly activePieSummaryTitle = computed(() => this.activePieCategoryName());
  readonly activePieSummaryPrimary = computed(() => {
    const active = this.activePieCategory();
    if (active) {
      return this.formatCurrency(active.total);
    }

    return this.formatCurrency(this.categoryPieTotal());
  });
  readonly activePieSummarySecondary = computed(() => {
    const active = this.activePieCategory();
    if (active) {
      const percentage = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(active.percentage);
      return `${percentage}% of total · ${active.receiptCount} receipt${active.receiptCount === 1 ? '' : 's'}`;
    }

    const categoryCount = this.categoryPieSlices().length;
    return `${categoryCount} categor${categoryCount === 1 ? 'y' : 'ies'} · ${this.categoryPieReceiptCount()} receipts`;
  });

  readonly categoryPieRangeLabel = computed(() => {
    switch (this.spendingTimeRange()) {
      case '1d': return 'Today by category';
      case '1w': return 'Past 7 days by category';
      case '1m': return `${this.selectedMonthLabel()} by category`;
      case '3m': return 'Past 3 months by category';
      case '1y': return 'Past year by category';
      case 'all': return 'All time by category';
    }
  });

  readonly timeRangeData = computed<TimeRangeDayPoint[]>(() => {
    const range = this.spendingTimeRange();
    if (range === '1m') return [];

    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    if (range === '1d') {
      const hourlyAmounts = new Map<number, number>();

      for (const receipt of this.receipts()) {
        const amount = this.receiptService.getEffectiveAmount(receipt);
        const dateTime = this.resolveReceiptDateTime(receipt);
        if (amount === null || !dateTime) continue;

        if (
          dateTime.getFullYear() !== today.getFullYear() ||
          dateTime.getMonth() !== today.getMonth() ||
          dateTime.getDate() !== today.getDate()
        ) {
          continue;
        }

        const hour = dateTime.getHours();
        hourlyAmounts.set(hour, (hourlyAmounts.get(hour) ?? 0) + amount);
      }

      let cumulative = 0;
      return Array.from({ length: 24 }, (_, hour) => {
        const amount = hourlyAmounts.get(hour) ?? 0;
        cumulative += amount;
        const pointDate = new Date(today.getFullYear(), today.getMonth(), today.getDate(), hour);

        return {
          day: pointDate.getDate(),
          amount,
          cumulative,
          month: pointDate.getMonth(),
          year: pointDate.getFullYear(),
          date: pointDate
        };
      });
    }

    let startDate: Date;

    switch (range) {
      case '1w':
        startDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
        break;
      case '3m':
        startDate = new Date(today.getFullYear(), today.getMonth() - 3, today.getDate());
        break;
      case '1y':
        startDate = new Date(today.getFullYear() - 1, today.getMonth(), today.getDate());
        break;
      case 'all': {
        let earliest: Date | null = null;
        for (const r of this.receipts()) {
          const d = this.resolveReceiptDate(r);
          if (d && (!earliest || d.getTime() < earliest.getTime())) earliest = d;
        }
        startDate = earliest ?? today;
        break;
      }
    }

    const totalDays = Math.max(1, Math.floor((today.getTime() - startDate.getTime()) / 86400000) + 1);
    const dayAmounts = new Map<number, number>();

    for (const receipt of this.receipts()) {
      const amount = this.receiptService.getEffectiveAmount(receipt);
      const date = this.resolveReceiptDate(receipt);
      if (amount === null || !date) continue;

      const receiptDay = new Date(date.getFullYear(), date.getMonth(), date.getDate());
      if (receiptDay < startDate || receiptDay > today) continue;
      const dayIndex = Math.floor((receiptDay.getTime() - startDate.getTime()) / 86400000);
      dayAmounts.set(dayIndex, (dayAmounts.get(dayIndex) ?? 0) + amount);
    }

    let cumulative = 0;
    return Array.from({ length: totalDays }, (_, i) => {
      const amount = dayAmounts.get(i) ?? 0;
      cumulative += amount;
      const pointDate = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
      return {
        day: i + 1,
        amount,
        cumulative,
        month: pointDate.getMonth(),
        year: pointDate.getFullYear(),
        date: pointDate
      };
    });
  });

  readonly timeRangeTotal = computed(() =>
    this.timeRangeData().reduce((sum, p) => sum + p.amount, 0)
  );

  readonly timeRangeActiveData = computed<TimeRangeDayPoint[]>(() => {
    const points = this.spendingTimeRange() === '1m' ? [] : this.timeRangeData();
    if (this.spendingTimeRange() === '1d') {
      return points;
    }
    const active = points.filter((point) => point.amount > 0);
    return active.length > 0 ? active : points.slice(-1);
  });

  readonly timeRangeSubtitle = computed(() => {
    switch (this.spendingTimeRange()) {
      case '1d': return 'Today';
      case '1w': return 'Past 7 days';
      case '1m': return '';
      case '3m': return 'Past 3 months';
      case '1y': return 'Past year';
      case 'all': return 'All time';
    }
  });

  readonly timeRangeChartPath = computed(() => {
    const data = this.timeRangeActiveData();

    if (!data.length) {
      return {
        linePath: '',
        areaPath: '',
        hasData: false,
        chartPoints: [] as TimeRangeChartPoint[],
        singlePointMarker: null as TimeRangeChartPoint | null
      };
    }

    const maxAmount = Math.max(...data.map(d => d.amount), 1);
    const width = 200;
    const height = 100;
    const padding = 5;

    const getX = (i: number) => data.length <= 1 ? width / 2 : (i / (data.length - 1)) * width;
    const getY = (amount: number) => padding + (height - padding * 2) - (amount / maxAmount) * (height - padding * 2);
    const chartPoints = data.map((point, index) => ({
      ...point,
      x: getX(index),
      y: getY(point.amount)
    }));

    let linePath = `M ${chartPoints[0].x} ${chartPoints[0].y}`;
    for (let i = 0; i < data.length - 1; i++) {
      const x1 = chartPoints[i].x, y1 = chartPoints[i].y;
      const x2 = chartPoints[i + 1].x, y2 = chartPoints[i + 1].y;
      const mx = (x1 + x2) / 2;
      linePath += ` C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`;
    }

    const lastX = chartPoints[chartPoints.length - 1].x;
    const firstX = chartPoints[0].x;
    const areaPath = `${linePath} L ${lastX} ${height} L ${firstX} ${height} Z`;
    const singlePointMarker = chartPoints.length === 1 && chartPoints[0].amount > 0
      ? chartPoints[0]
      : null;

    return {
      linePath,
      areaPath,
      hasData: data.some((point) => point.amount > 0),
      chartPoints,
      singlePointMarker
    };
  });

  readonly hoveredTimeRangeChartPoint = computed(() => {
    if (this.spendingTimeRange() === '1m') {
      return null;
    }

    const hovered = this.hoveredDay();
    if (!hovered) {
      return null;
    }

    return this.timeRangeChartPath().chartPoints.find((point) =>
      point.date.getTime() === hovered.date.getTime()
    ) ?? null;
  });

  readonly timeRangeAxisLabels = computed<TimeRangeAxisLabel[]>(() => {
    if (this.spendingTimeRange() !== '1d') {
      return [];
    }

    const chartPoints = this.timeRangeChartPath().chartPoints;
    if (!chartPoints.length) {
      return [];
    }

    const indexes = [0, 6, 12, 18, 23].filter((index, position, values) =>
      index < chartPoints.length && values.indexOf(index) === position
    );

    return indexes.map((index) => ({
      key: `hour-${index}`,
      label: chartPoints[index].date.toLocaleTimeString('en-US', { hour: 'numeric' }),
      position: chartPoints[index].x / 200 * 100
    }));
  });

  // Keep for backward compatibility
  readonly currentMonthSpend = this.selectedMonthSpend;

  readonly selectedMonthReceiptCount = computed(() => {
    return this.selectedMonthReceipts().length;
  });

  // Keep for backward compatibility
  readonly currentMonthReceiptCount = this.selectedMonthReceiptCount;

  // Month navigation
  goToPreviousMonth(): void {
    this.receiptService.goToPreviousMonth();
  }

  goToNextMonth(): void {
    this.receiptService.goToNextMonth();
  }

  goToCurrentMonth(): void {
    this.receiptService.goToCurrentMonth();
  }

  // Month picker - Card (stats section)
  toggleMonthPickerCard(): void {
    this.showMonthPickerCard.set(!this.showMonthPickerCard());
    this.showMonthPickerGraph.set(false); // Close the other picker
  }

  closeMonthPickerCard(): void {
    this.showMonthPickerCard.set(false);
  }

  // Month picker - Graph section
  toggleMonthPickerGraph(): void {
    this.showMonthPickerGraph.set(!this.showMonthPickerGraph());
    this.showMonthPickerCard.set(false); // Close the other picker
  }

  closeMonthPickerGraph(): void {
    this.showMonthPickerGraph.set(false);
  }

  closeAllMonthPickers(): void {
    this.showMonthPickerCard.set(false);
    this.showMonthPickerGraph.set(false);
  }

  selectMonthFromCard(year: number, month: number): void {
    this.receiptService.selectedYear.set(year);
    this.receiptService.selectedMonth.set(month);
    this.closeMonthPickerCard();
  }

  selectMonthFromGraph(year: number, month: number): void {
    this.receiptService.selectedYear.set(year);
    this.receiptService.selectedMonth.set(month);
    this.closeMonthPickerGraph();
  }

  selectAnyMonth(value: string, source: MonthPickerSource): void {
    const match = /^(\d{4,})-(\d{2})$/.exec(value);
    if (!match) return;

    const year = Number(match[1]);
    const month = Number(match[2]) - 1;
    if (!Number.isInteger(year) || month < 0 || month > 11) return;

    if (source === 'card') {
      this.selectMonthFromCard(year, month);
    } else {
      this.selectMonthFromGraph(year, month);
    }
  }

  selectCurrentMonthFrom(source: MonthPickerSource): void {
    const now = new Date();
    if (source === 'card') {
      this.selectMonthFromCard(now.getFullYear(), now.getMonth());
    } else {
      this.selectMonthFromGraph(now.getFullYear(), now.getMonth());
    }
  }

  // Search functionality
  readonly filteredReceipts = computed(() => {
    const query = this.searchQuery().toLowerCase().trim();
    const receipts = this.receipts();

    if (!query) {
      return receipts.slice(0, 10); // Show last 10 when no search
    }

    return receipts.filter(r => {
      // Search by merchant name
      const merchantMatch = r.merchant?.canonicalName?.toLowerCase().includes(query) ||
        r.merchant?.rawName?.toLowerCase().includes(query);

      // Search by amount (as string)
      const amountMatch = this.receiptService.getEffectiveAmount(r)?.toString().includes(query);

      // Search by date
      const dateValue = r.date || r.extraction?.date?.value || '';
      const dateMatch = dateValue.toLowerCase().includes(query);

      // Search by file name
      const fileMatch = r.file?.originalName?.toLowerCase().includes(query);

      return merchantMatch || amountMatch || dateMatch || fileMatch;
    });
  });

  clearSearch(): void {
    this.searchQuery.set('');
    this.searchFocused.set(false);
  }

  toggleShowAllReceipts(): void {
    this.showAllReceipts.update(show => !show);
  }

  onSearchBlur(): void {
    // Delay to allow clicking on results
    setTimeout(() => {
      this.searchFocused.set(false);
    }, 200);
  }

  // Recent receipts (last 5 or all if expanded) - now uses filtered if searching
  readonly recentReceipts = computed(() => {
    if (this.searchQuery().trim()) {
      return this.filteredReceipts();
    }
    if (this.showAllReceipts()) {
      return this.receipts();
    }
    return this.receipts().slice(0, 5);
  });

  // Get first receipt that needs review
  getFirstNeedsReviewId(): string {
    const receipt = this.receipts().find(r => r.status === 'needs_review');
    return receipt?.id || '';
  }

  // Group all receipts by month for gallery view
  readonly receiptsGroupedByMonth = computed(() => {
    const receipts = this.receipts();
    const groups: Map<string, MonthGroup> = new Map();

    for (const receipt of receipts) {
      const date = this.resolveReceiptDate(receipt);
      if (!date) {
        continue;
      }

      const year = date.getFullYear();
      const month = date.getMonth();

      const key = `${year}-${month}`;
      if (!groups.has(key)) {
        const label = new Date(year, month, 1).toLocaleDateString('en-US', {
          month: 'long',
          year: 'numeric'
        });
        groups.set(key, { year, month, label, receipts: [] });
      }
      groups.get(key)!.receipts.push(receipt);
    }

    // Sort groups by date (newest first)
    return Array.from(groups.values()).sort((a, b) => {
      if (a.year !== b.year) return b.year - a.year;
      return b.month - a.month;
    });
  });

  // Get visible month groups based on infinite scroll
  // Prioritizes the selected month to appear first
  readonly visibleMonthGroups = computed(() => {
    const allGroups = this.receiptsGroupedByMonth();
    const selectedMonth = this.receiptService.selectedMonth();
    const selectedYear = this.receiptService.selectedYear();

    // Find if the selected month exists in groups
    const selectedIndex = allGroups.findIndex(
      g => g.month === selectedMonth && g.year === selectedYear
    );

    // If selected month is found and not already first, reorder
    if (selectedIndex > 0) {
      const reordered = [...allGroups];
      const [selectedGroup] = reordered.splice(selectedIndex, 1);
      reordered.unshift(selectedGroup);
      return reordered.slice(0, this.visibleMonthCount());
    }

    return allGroups.slice(0, this.visibleMonthCount());
  });

  // Spending by category for current month
  readonly categorySpending = computed(() => {
    const now = new Date();
    const currentMonth = now.getMonth();
    const currentYear = now.getFullYear();

    // Filter receipts for current month with final status
    const monthReceipts = this.receipts().filter(r => {
      const amount = this.receiptService.getEffectiveAmount(r);
      if (amount === null) return false;
      const receiptDate = this.resolveReceiptDate(r);
      if (!receiptDate) return false;
      return receiptDate.getMonth() === currentMonth &&
        receiptDate.getFullYear() === currentYear &&
        (r.status === 'final' || r.status === 'extracted');
    });

    // Group by category
    const categoryTotals: Record<string, { total: number; category: Category }> = {};
    let maxTotal = 0;

    for (const receipt of monthReceipts) {
      const categoryId = receipt.category?.id || 'other';
      const category = getCategoryById(categoryId) || DEFAULT_CATEGORIES.find(c => c.id === 'other')!;

      if (!categoryTotals[categoryId]) {
        categoryTotals[categoryId] = { total: 0, category };
      }
      categoryTotals[categoryId].total += this.receiptService.getEffectiveAmount(receipt) ?? 0;
      maxTotal = Math.max(maxTotal, categoryTotals[categoryId].total);
    }

    // Convert to array and sort by total
    return Object.values(categoryTotals)
      .map(({ total, category }) => ({
        id: category.id,
        name: category.name,
        icon: category.icon,
        color: category.color,
        total,
        percentage: maxTotal > 0 ? (total / maxTotal) * 100 : 0
      }))
      .sort((a, b) => b.total - a.total)
      .slice(0, 5); // Top 5 categories
  });

  // Effect to load image URLs when receipts or visible months change
  private receiptsEffect = effect(() => {
    // React to changes in visible month groups (which depends on receipts)
    const visibleGroups = this.visibleMonthGroups();
    if (visibleGroups.length > 0) {
      // Load image URLs for visible receipts
      this.loadVisibleImageUrls();
    }
  });

  private shareProfileEffect = effect(() => {
    const profile = this.user();
    if (!profile) {
      return;
    }

    const fullName = `${profile.firstName ?? ''} ${profile.lastName ?? ''}`.trim();
    if (!this.shareOwnerName() && fullName) {
      this.shareOwnerName.set(fullName);
    }

    if (!this.shareOwnerEmail() && profile.email) {
      this.shareOwnerEmail.set(profile.email);
    }
  });

  ngOnInit(): void {
    const tour = this.route.snapshot.queryParamMap.get('tour') === '1';
    const requestedUpload = this.route.snapshot.queryParamMap.get('addReceipt') === '1';
    const resumedUpload = !tour && takeFirstReceiptEntry(this.user()?.id);
    const upload = requestedUpload || resumedUpload;
    this.tour.enterHome();
    if (tour) { this.guideInitialized = true; this.tour.start(); }
    else if (upload) this.guideInitialized = true;
    void this.onboarding.load();
    if (tour || requestedUpload) {
      void this.router.navigate([], { relativeTo: this.route, queryParams: { tour: null, addReceipt: null }, queryParamsHandling: 'merge', replaceUrl: true });
    }
    if (upload) this.openUploadModal();
    // Subscribe to real-time receipt updates
    this.receiptService.subscribeToReceipts();
    void this.loadReceiptForwardingAddress();
  }

  ngOnDestroy(): void {
    this.receiptService.unsubscribeFromReceipts();
    this.addReceiptObserver?.disconnect();
  }

  ngAfterViewInit(): void {
    const target = this.addReceiptButton?.nativeElement;
    if (!target || typeof IntersectionObserver === 'undefined') {
      this.showDesktopFab.set(true);
      return;
    }

    this.addReceiptObserver = new IntersectionObserver(entries => {
      const entry = entries[0];
      this.showDesktopFab.set(!entry.isIntersecting);
    }, { threshold: 0.1 });

    this.addReceiptObserver.observe(target);
  }

  // Load image URLs for visible month groups
  async loadVisibleImageUrls(): Promise<void> {
    const visibleReceipts = this.visibleMonthGroups().flatMap(g => g.receipts);
    for (const receipt of visibleReceipts) {
      if (receipt.file?.storagePath && !this.imageUrls()[receiptPreviewPath(receipt)]) {
        this.loadImageUrl(receipt);
      }
    }
  }

  // Load a single image URL (handles both images and PDFs)
  async loadImageUrl(receipt: Receipt): Promise<void> {
    const storagePath = receiptPreviewPath(receipt);

    if (!storagePath) return;

    // Skip if already loaded or loading
    if (this.imageUrls()[storagePath] || this.loadingImages().has(storagePath)) {
      return;
    }

    // Mark as loading
    this.loadingImages.update(set => {
      const newSet = new Set(set);
      newSet.add(storagePath);
      return newSet;
    });

    try {
      const url = await this.receiptService.getReceiptPreviewUrl(receipt);

      // Check if it's a PDF - if so, generate a thumbnail
      if (this.isPdf(receipt)) {
        try {
          const thumbnailUrl = await this.pdfThumbnailService.generateThumbnail(url, 0.8);
          this.imageUrls.update(urls => ({
            ...urls,
            [storagePath]: thumbnailUrl
          }));
        } catch (pdfError) {
          console.error('Failed to generate PDF thumbnail:', pdfError);
          // Store the original URL as fallback (will show PDF icon)
          this.imageUrls.update(urls => ({
            ...urls,
            [storagePath]: url
          }));
        }
      } else {
        // Regular image - just store the URL
        this.imageUrls.update(urls => ({
          ...urls,
          [storagePath]: url
        }));
      }
    } catch (error) {
      console.error('Failed to load image URL:', error);
    } finally {
      this.loadingImages.update(set => {
        const newSet = new Set(set);
        newSet.delete(storagePath);
        return newSet;
      });
    }
  }

  // Handle scroll for infinite loading
  @HostListener('window:scroll')
  onScroll(): void {
    if (this.isLoadingMore() || !this.hasMoreMonths()) {
      return;
    }

    const scrollPosition = window.innerHeight + window.scrollY;
    const documentHeight = document.documentElement.scrollHeight;
    const threshold = 300; // Load more when 300px from bottom

    if (scrollPosition >= documentHeight - threshold) {
      this.loadMoreMonths();
    }
  }

  // Load more months
  async loadMoreMonths(): Promise<void> {
    if (this.isLoadingMore() || !this.hasMoreMonths()) {
      return;
    }

    this.isLoadingMore.set(true);

    // Simulate a small delay for smooth UX
    await new Promise(resolve => setTimeout(resolve, 200));

    this.visibleMonthCount.update(count => count + 2);

    // Load image URLs for newly visible receipts
    await this.loadVisibleImageUrls();

    this.isLoadingMore.set(false);
  }

  // Get image URL for a receipt
  getImageUrl(receipt: Receipt): string | null {
    return this.imageUrls()[receiptPreviewPath(receipt)] || null;
  }

  // Check if image is loading
  isImageLoading(receipt: Receipt): boolean {
    return this.loadingImages().has(receiptPreviewPath(receipt));
  }

  // Check if file is a PDF
  isPdf(receipt: Receipt): boolean {
    return receipt.file?.mimeType === 'application/pdf' ||
      receipt.file?.originalName?.toLowerCase().endsWith('.pdf');
  }

  // Navigate to receipt detail
  navigateToReceipt(receiptId: string, event?: Event): void {
    event?.stopPropagation(); // Prevent backdrop click from clearing selection
    this.tour.receiptOpened(receiptId);
    this.router.navigate(['/app/receipt', receiptId]);
  }

  // TrackBy functions for ngFor performance
  trackMonthGroup(index: number, group: MonthGroup): string {
    return `${group.year}-${group.month}`;
  }

  trackReceipt(index: number, receipt: Receipt): string {
    return receipt.id;
  }

  getMonthGroupKey(group: MonthGroup): string {
    return `${group.year}-${group.month}`;
  }

  toggleDownloadMenu(group: MonthGroup): void {
    const key = this.getMonthGroupKey(group);
    this.downloadMenuOpenKey.update((openKey) => (openKey === key ? null : key));
    this.tour.menuChanged(this.downloadMenuOpenKey() !== null);
  }

  closeDownloadMenu(): void {
    this.downloadMenuOpenKey.set(null);
    this.tour.menuChanged(false);
  }

  downloadMonthCsv(monthGroup: MonthGroup): void {
    if (this.downloadingCsvKey()) {
      return;
    }

    const key = this.getMonthGroupKey(monthGroup);
    this.downloadingCsvKey.set(key);
    this.monthCsvError.set(null);

    try {
      if (!monthGroup.receipts.length) {
        throw new Error('No receipts available for this month yet.');
      }

      const rows: string[] = [];
      rows.push(['Merchant', 'Date', 'Amount'].map(this.escapeCsvValue).join(','));

      let total = 0;

      for (const receipt of monthGroup.receipts) {
        const merchant = receipt.merchant?.canonicalName
          || receipt.merchant?.rawName
          || receipt.extraction?.supplierName?.value
          || 'Unknown';
        const date = receipt.date || receipt.extraction?.date?.value || '';
        const amount = this.receiptService.getEffectiveAmount(receipt);
        if (amount !== null) {
          total += amount;
        }

        rows.push([
          merchant,
          date,
          amount !== null ? amount.toFixed(2) : ''
        ].map(this.escapeCsvValue).join(','));
      }

      rows.push([
        'Total',
        '',
        total.toFixed(2)
      ].map(this.escapeCsvValue).join(','));

      const csvBlob = new Blob([rows.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const downloadUrl = URL.createObjectURL(csvBlob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      const safeLabel = monthGroup.label.replace(/\\s+/g, '-');
      link.download = `${safeLabel}-receipts.csv`;
      document.body.appendChild(link);
      link.click();
      trackReceiptDownload(this.user()?.id, 'csv');
      this.tour.downloaded('export');
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 250);
    } catch (error: any) {
      console.error('CSV download failed', error);
      this.monthCsvError.set({
        key,
        message: error?.message || 'Failed to download CSV. Please try again.'
      });
    } finally {
      this.downloadingCsvKey.set(null);
      this.closeDownloadMenu();
    }
  }

  async downloadMonthReceipts(monthGroup: MonthGroup): Promise<void> {
    if (this.downloadingMonthKey()) {
      return;
    }

    const key = this.getMonthGroupKey(monthGroup);
    this.downloadingMonthKey.set(key);
    this.monthDownloadError.set(null);

    try {
      if (!monthGroup.receipts.length) {
        throw new Error('No receipts available for this month yet.');
      }

      const { PDFDocument } = await this.loadPdfLib();
      const pdfDoc = await PDFDocument.create();
      let appendedPages = 0;

      for (const receipt of monthGroup.receipts) {
        try {
          if (!receipt.file?.storagePath) {
            continue;
          }

          const blob = await this.fetchReceiptBlob(receipt);
          const mimeType = this.getReceiptMimeType(receipt, blob);

          if (this.isPdf(receipt) || mimeType === 'application/pdf') {
            const sourcePdf = await PDFDocument.load(await blob.arrayBuffer());
            const copiedPages = await pdfDoc.copyPages(sourcePdf, sourcePdf.getPageIndices());
            copiedPages.forEach(page => pdfDoc.addPage(page));
            appendedPages += copiedPages.length;
          } else {
            const { bytes, type } = await this.normalizeImageBlob(blob, receipt);
            const embeddedImage = type === 'png'
              ? await pdfDoc.embedPng(bytes)
              : await pdfDoc.embedJpg(bytes);

            const pageWidth = 612; // Letter
            const pageHeight = 792;
            const margin = 36;
            const maxWidth = pageWidth - margin * 2;
            const maxHeight = pageHeight - margin * 3;

            const dimensions = embeddedImage.scale(1);
            const scale = Math.min(maxWidth / dimensions.width, maxHeight / dimensions.height, 1);
            const scaledWidth = dimensions.width * scale;
            const scaledHeight = dimensions.height * scale;

            const page = pdfDoc.addPage([pageWidth, pageHeight]);
            page.drawImage(embeddedImage, {
              x: (pageWidth - scaledWidth) / 2,
              y: margin * 1.5,
              width: scaledWidth,
              height: scaledHeight
            });

            const caption = this.buildReceiptCaption(receipt);
            const text = caption.length > 90 ? `${caption.slice(0, 87)}…` : caption;
            page.drawText(text, {
              x: margin,
              y: margin / 2,
              size: 12,
              maxWidth: pageWidth - margin * 2
            });

            appendedPages += 1;
          }
        } catch (innerError) {
          console.error('Failed to add receipt to PDF', innerError);
        }
      }

      if (appendedPages === 0) {
        throw new Error('Unable to prepare this download. Please try again later.');
      }

      const pdfBytes = await pdfDoc.save();
      const pdfBuffer = pdfBytes.buffer.slice(0) as ArrayBuffer;
      const pdfBlob = new Blob([pdfBuffer], { type: 'application/pdf' });
      const downloadUrl = URL.createObjectURL(pdfBlob);
      const link = document.createElement('a');
      link.href = downloadUrl;
      const safeLabel = monthGroup.label.replace(/\\s+/g, '-');
      link.download = `${safeLabel}-receipts.pdf`;
      document.body.appendChild(link);
      link.click();
      trackReceiptDownload(this.user()?.id, 'pdf');
      this.tour.downloaded('export');
      document.body.removeChild(link);
      setTimeout(() => URL.revokeObjectURL(downloadUrl), 250);
    } catch (error: any) {
      console.error('Download failed', error);
      this.monthDownloadError.set({
        key,
        message: error?.message || 'Failed to download this month. Please try again.'
      });
    } finally {
      this.downloadingMonthKey.set(null);
      this.closeDownloadMenu();
    }
  }

  async logout() {
    this.menuOpen.set(false);
    await this.authService.logout();
    await this.router.navigateByUrl('/login');
  }

  async openBillingPortal() {
    this.billingPortalError.set(null);
    if (!this.hasBillingPortalAccess()) {
      this.billingPortalError.set('Billing portal becomes available after you start a subscription.');
      return;
    }

    this.billingPortalLoading.set(true);
    try {
      const portal = httpsCallable(this.functions, 'createPortalSession');
      const response = await portal({});
      const data = response.data as { url?: string };
      if (!data?.url) {
        throw new Error('Missing portal URL from server.');
      }
      window.location.assign(data.url);
    } catch (error) {
      console.error('Failed to open billing portal', error);
      this.billingPortalError.set('Unable to open billing portal right now.');
    } finally {
      this.billingPortalLoading.set(false);
    }
  }

  async loadReceiptForwardingAddress(): Promise<void> {
    const profile = this.user();
    if (!profile) {
      return;
    }

    const storedAddress = (profile.receiptForwardingAddress ?? '').trim();
    const storedFallbacks = Array.isArray(profile.receiptForwardingFallbackAddresses)
      ? profile.receiptForwardingFallbackAddresses.filter(
          (value): value is string => typeof value === 'string' && value.trim().length > 0
        )
      : [];
    if (!this.shouldRefreshStoredForwardingAddress(storedAddress)) {
      this.forwardingAddress.set(storedAddress);
      this.forwardingFallbackAddresses.set(storedFallbacks);
      this.forwardingAddressError.set(null);
      this.forwardingAddressLoading.set(false);
      return;
    }

    this.forwardingAddressLoading.set(true);
    this.forwardingAddressError.set(null);

    try {
      const callable = httpsCallable(this.functions, 'generateReceiptForwardingAddress');
      const response = await callable({});
      const data = response.data as { emailAddress?: string; fallbackAddresses?: string[] };
      if (!data?.emailAddress) {
        throw new Error('Missing forwarding address response.');
      }
      this.forwardingAddress.set(data.emailAddress);
      this.forwardingFallbackAddresses.set(
        Array.isArray(data.fallbackAddresses)
          ? data.fallbackAddresses.filter((value): value is string => typeof value === 'string' && value.length > 0)
          : []
      );
    } catch (error) {
      console.error('Failed to load forwarding address', error);
      this.forwardingAddressError.set('Email forwarding is not configured yet.');
    } finally {
      this.forwardingAddressLoading.set(false);
    }
  }

  async copyForwardingAddress(): Promise<void> {
    const address = this.forwardingAddress();
    if (!address) {
      return;
    }

    await this.copyAddressToClipboard(address, true);
  }

  async copyFallbackForwardingAddress(address: string): Promise<void> {
    if (!address) {
      return;
    }

    await this.copyAddressToClipboard(address, false);
  }

  private async copyAddressToClipboard(address: string, markPrimaryCopied: boolean): Promise<void> {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(address);
      } else if (typeof document !== 'undefined') {
        const textarea = document.createElement('textarea');
        textarea.value = address;
        textarea.style.position = 'fixed';
        textarea.style.opacity = '0';
        document.body.appendChild(textarea);
        textarea.select();
        document.execCommand('copy');
        document.body.removeChild(textarea);
      }

      if (markPrimaryCopied) {
        this.forwardingAddressCopied.set(true);
        setTimeout(() => this.forwardingAddressCopied.set(false), 2500);
      }
    } catch (error) {
      console.error('Failed to copy forwarding address', error);
      this.forwardingAddressError.set('Unable to copy forwarding address.');
    }
  }

  toggleTheme() {
    this.theme.toggleTheme();
  }

  toggleMenu() {
    this.menuOpen.update((open) => !open);
  }

  openUploadModal() {
    this.showUploadModal.set(true);
    this.tour.uploadOpened();
  }

  closeUploadModal() {
    this.showUploadModal.set(false);
    this.tour.uploadClosed();
  }

  onUploadComplete(receipt: Receipt) {
    this.tour.uploaded(receipt.id, receipt.status);
    this.onboarding.receiptCount.update(count => count === null ? null : count + 1);
    this.showUploadModal.set(false);
    // Receipt will appear automatically via real-time subscription
  }

  onUploadError(error: string) {
    console.error('Upload error:', error);
    if (error === 'FREE_PLAN_LIMIT_REACHED') {
      this.showUploadModal.set(false);
      this.menuOpen.set(false);
      this.router.navigate(['/app/pricing'], { queryParams: { limit: 'free' } });
    }
  }

  private escapeCsvValue(value: string): string {
    return `"${value.replace(/"/g, '""')}"`;
  }

  async deleteReceipt(receipt: Receipt, event: Event) {
    event.stopPropagation();

    if (!confirm('Are you sure you want to delete this receipt?')) {
      return;
    }

    try {
      await this.receiptService.deleteReceipt(receipt.id);
    } catch (error) {
      console.error('Failed to delete receipt:', error);
    }
  }

  // Status badge styling
  getStatusBadgeClass(status: ReceiptStatus): string {
    switch (status) {
      case 'uploaded':
        return 'bg-blue-100 text-blue-700 dark:bg-blue-900/30 dark:text-blue-400';
      case 'processing':
        return 'bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400';
      case 'extracted':
        return 'bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400';
      case 'needs_review':
        return 'bg-orange-100 text-orange-700 dark:bg-orange-900/30 dark:text-orange-400';
      case 'final':
        return 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400';
      default:
        return 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-400';
    }
  }

  getStatusLabel(status: ReceiptStatus): string {
    switch (status) {
      case 'uploaded': return 'Uploaded';
      case 'processing': return 'Processing';
      case 'extracted': return 'Extracted';
      case 'needs_review': return 'Needs Review';
      case 'final': return 'Complete';
      default: return status;
    }
  }

  // Get category info
  getCategoryIcon(categoryId?: string): string {
    if (!categoryId) return '📦';
    const category = getCategoryById(categoryId);
    return category?.icon || '📦';
  }

  getCategoryName(categoryId?: string): string {
    if (!categoryId) return 'Uncategorized';
    const category = getCategoryById(categoryId);
    return category?.name || 'Other';
  }

  private loadPdfLib(): Promise<typeof import('pdf-lib')> {
    if (!this.pdfLibPromise) {
      this.pdfLibPromise = import('pdf-lib');
    }
    return this.pdfLibPromise;
  }

  private buildReceiptCaption(receipt: Receipt): string {
    const parts: string[] = [];

    if (receipt.merchant?.canonicalName) {
      parts.push(receipt.merchant.canonicalName);
    } else if (receipt.merchant?.rawName) {
      parts.push(receipt.merchant.rawName);
    } else if (receipt.file?.originalName) {
      parts.push(receipt.file.originalName);
    }

    const amount = this.receiptService.getEffectiveAmount(receipt);
    if (amount !== null) {
      parts.push(this.formatCurrency(amount));
    }

    const date = this.resolveReceiptDate(receipt);
    if (date) {
      parts.push(date.toLocaleDateString('en-US'));
    }

    return parts.join(' • ') || 'Receipt';
  }

  private getReceiptMimeType(receipt: Receipt, blob: Blob): string {
    return blob?.type || receipt.file?.mimeType || '';
  }

  private async fetchReceiptBlob(receipt: Receipt): Promise<Blob> {
    if (!receipt.file?.storagePath) {
      throw new Error('Missing file path for receipt.');
    }

    const url = await this.receiptService.getReceiptFileUrl(receipt.file.storagePath);
    return this.fetchBlobWithXHR(url);
  }

  private async normalizeImageBlob(blob: Blob, receipt: Receipt): Promise<{ bytes: Uint8Array; type: 'jpg' | 'png' }> {
    const mimeType = this.getReceiptMimeType(receipt, blob).toLowerCase();
    const fileName = receipt.file?.originalName?.toLowerCase() || '';
    const asUint8Array = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

    const isPng = mimeType.includes('png') || fileName.endsWith('.png');
    if (isPng) {
      return { bytes: await asUint8Array(blob), type: 'png' };
    }

    const isJpeg = mimeType.includes('jpeg') || mimeType.includes('jpg') || fileName.endsWith('.jpg') || fileName.endsWith('.jpeg');
    if (isJpeg) {
      return { bytes: await asUint8Array(blob), type: 'jpg' };
    }

    const isWebp = mimeType.includes('webp') || fileName.endsWith('.webp');
    if (isWebp) {
      const converted = await this.convertImageViaCanvas(blob, 'image/png');
      return { bytes: await asUint8Array(converted), type: 'png' };
    }

    const isHeic = mimeType.includes('heic') || mimeType.includes('heif') || fileName.endsWith('.heic') || fileName.endsWith('.heif');
    if (isHeic) {
      const heic2anyModule = await import('heic2any');
      const heic2any = (heic2anyModule as any).default ?? heic2anyModule;
      const converted = await heic2any({
        blob,
        toType: 'image/jpeg',
        quality: 0.9
      });
      const normalizedBlob = Array.isArray(converted) ? converted[0] : converted;
      return { bytes: await asUint8Array(normalizedBlob), type: 'jpg' };
    }

    const fallback = await this.convertImageViaCanvas(blob, 'image/jpeg');
    return { bytes: await asUint8Array(fallback), type: 'jpg' };
  }

  private convertImageViaCanvas(blob: Blob, outputType: 'image/png' | 'image/jpeg'): Promise<Blob> {
    if (typeof document === 'undefined') {
      return Promise.reject(new Error('Image conversion is not supported in this environment.'));
    }

    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.crossOrigin = 'anonymous';

      image.onload = () => {
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth || image.width || 0;
        canvas.height = image.naturalHeight || image.height || 0;
        const context = canvas.getContext('2d');

        if (!context) {
          URL.revokeObjectURL(url);
          reject(new Error('Unable to convert image.'));
          return;
        }

        context.drawImage(image, 0, 0);
        canvas.toBlob((converted) => {
          URL.revokeObjectURL(url);
          if (converted) {
            resolve(converted);
          } else {
            reject(new Error('Image conversion failed.'));
          }
        }, outputType, 0.95);
      };

      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error('Failed to load image for conversion.'));
      };

      image.src = url;
    });
  }

  private fetchBlobWithXHR(url: string): Promise<Blob> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.responseType = 'blob';

      xhr.onload = () => {
        if (xhr.status === 200) {
          resolve(xhr.response);
        } else {
          reject(new Error(`Failed to download receipt (${xhr.status}).`));
        }
      };

      xhr.onerror = () => {
        reject(new Error('Network error while downloading receipt.'));
      };

      xhr.send();
    });
  }

  // Format currency
  formatCurrency(amount?: number): string {
    if (amount === undefined || amount === null) return '-';
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD'
    }).format(amount);
  }

  formatCompactCurrency(amount: number): string {
    if (Math.abs(amount) < 1000) {
      return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        maximumFractionDigits: 0
      }).format(amount);
    }

    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD',
      notation: 'compact',
      minimumFractionDigits: Math.abs(amount) < 10_000 ? 1 : 0,
      maximumFractionDigits: 1
    }).format(amount);
  }

  // Format date
  formatDate(dateString?: string): string {
    if (!dateString) return '-';
    const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(dateString) ? `${dateString}T12:00:00` : dateString);
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric'
    });
  }

  // Format file upload date from Firestore timestamp
  formatUploadDate(timestamp: any): string {
    if (!timestamp) return '';
    const date = timestamp.toDate ? timestamp.toDate() : new Date(timestamp);
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit'
    });
  }

  setGraphViewMode(mode: GraphViewMode): void {
    this.graphViewMode.set(mode);
    this.hoveredDay.set(null);
    this.hoveredHistogramMonth.set(null);
    this.hoveredPieCategory.set(null);
    if (mode === 'histogram' || mode === 'pie') {
      this.clearDaySelection();
      this.closeMonthPickerGraph();
    }
  }

  setSpendingTimeRange(range: SpendingTimeRange): void {
    this.spendingTimeRange.set(range);
    this.hoveredDay.set(null);
    this.hoveredHistogramMonth.set(null);
    this.hoveredPieCategory.set(null);
    this.clearDaySelection();
    if (range !== '1m') {
      this.closeMonthPickerGraph();
    }
  }

  setHistogramRange(range: HistogramRange): void {
    this.histogramRange.set(range);
    this.hoveredHistogramMonth.set(null);
  }

  setHoveredPieCategory(slice: CategoryPieSlice): void {
    this.hoveredPieCategory.set(slice);
  }

  setHoveredMonthDay(day: { day: number; amount: number; cumulative: number }): void {
    const year = this.receiptService.selectedYear();
    const month = this.receiptService.selectedMonth();
    this.hoveredDay.set({
      ...day,
      month,
      year,
      date: new Date(year, month, day.day)
    });
  }

  setHoveredTimeRangePoint(point: TimeRangeChartPoint): void {
    this.hoveredDay.set(point);
  }

  getHistogramBarHeight(amount: number): number {
    const maxAmount = this.histogramMaxAmount();
    if (maxAmount <= 0 || amount <= 0) {
      return 0;
    }
    return (amount / maxAmount) * 100;
  }

  trackHistogramMonth(index: number, month: HistogramMonthPoint): string {
    return month.monthKey;
  }

  trackHistogramYAxisTick(index: number, tick: HistogramYAxisTick): string {
    return tick.key;
  }

  trackPieCategory(index: number, slice: CategoryPieSlice): string {
    return slice.id;
  }

  getPieSliceTransform(slice: CategoryPieSlice): string | null {
    if (this.activePieCategory()?.id !== slice.id) {
      return null;
    }

    const point = this.polarToPiePoint(slice.midAngle, 5);
    return `translate(${(point.x - 120).toFixed(2)} ${(point.y - 120).toFixed(2)})`;
  }

  getPieSliceAriaLabel(slice: CategoryPieSlice): string {
    return `${slice.name}: ${this.formatCurrency(slice.total)}, ${Math.round(slice.percentage)}% of spending`;
  }

  // Click on a day in the graph to filter receipts
  onDayClick(day: { day: number; amount: number; cumulative: number }, event?: Event): void {
    // Stop propagation so backdrop doesn't immediately clear the selection
    event?.stopPropagation();

    const selectedMonth = this.receiptService.selectedMonth();
    const selectedYear = this.receiptService.selectedYear();

    // Always select the clicked day (clicking elsewhere will clear it)
    this.selectedDay.set({
      day: day.day,
      month: selectedMonth,
      year: selectedYear
    });
  }

  // Clear day selection
  clearDaySelection(): void {
    this.selectedDay.set(null);
  }

  // Check if a receipt matches the selected day
  isReceiptForSelectedDay(receipt: Receipt): boolean {
    const selection = this.selectedDay();
    if (!selection) return true; // No selection means all receipts are "selected"

    const receiptDate = this.resolveReceiptDate(receipt);
    if (!receiptDate) return false;
    return receiptDate.getDate() === selection.day &&
      receiptDate.getMonth() === selection.month &&
      receiptDate.getFullYear() === selection.year;
  }

  // Check if a receipt matches the active day (selected or hovered)
  // Selected takes priority over hovered
  isReceiptForActiveDay(receipt: Receipt): boolean {
    const activeDate = this.getActiveSpendingDate();
    if (!activeDate) return true;

    const receiptDate = this.resolveReceiptDate(receipt);
    if (!receiptDate) return false;

    return receiptDate.getDate() === activeDate.day &&
      receiptDate.getMonth() === activeDate.month &&
      receiptDate.getFullYear() === activeDate.year;
  }

  // Get amount for a specific day from daily spending data
  getAmountForDay(day: number): number {
    const data = this.dailySpendingData();
    const dayData = data.find(d => d.day === day);
    return dayData?.amount ?? 0;
  }

  // Get the amount for the active day (hovered takes priority, then selected)
  getActiveDayAmount(): number {
    const hovered = this.hoveredDay();
    if (hovered) {
      return hovered.amount;
    }

    const selection = this.selectedDay();
    if (selection) {
      return this.getAmountForDay(selection.day);
    }

    return 0;
  }

  getHoveredDayLabel(): string {
    const hovered = this.hoveredDay();
    return hovered ? this.formatSpendingPointLabel(hovered) : '';
  }

  getSelectedDayLabel(): string {
    const selection = this.selectedDay();
    if (!selection) {
      return '';
    }

    return this.formatDateLabel(new Date(selection.year, selection.month, selection.day));
  }

  getActiveDayLabel(): string {
    return this.getHoveredDayLabel() || this.getSelectedDayLabel();
  }

  getTimeRangePointAriaLabel(point: TimeRangeChartPoint): string {
    return `${this.formatSpendingPointLabel(point)}: ${this.formatCurrency(point.amount)}`;
  }

  isMonthGroupForActiveDay(month: number, year: number): boolean {
    const activeDate = this.getActiveSpendingDate();
    return !!activeDate && activeDate.month === month && activeDate.year === year;
  }

  // Chart helper methods for Robinhood-style graph
  getChartX(day: number): number {
    const data = this.dailySpendingData();
    if (data.length <= 1) return 100;
    return ((day - 1) / (data.length - 1)) * 200;
  }

  getChartY(amount: number): number {
    const data = this.dailySpendingData();
    const maxValue = Math.max(...data.map(d => d.amount), 1);
    const height = 100;
    const padding = 5;
    const chartHeight = height - padding * 2;
    return padding + chartHeight - (amount / maxValue) * chartHeight;
  }

  getReceiptAmount(receipt: Receipt): number | null {
    return this.receiptService.getEffectiveAmount(receipt);
  }

  private resolveReceiptDate(receipt: Receipt): Date | null {
    return this.receiptService.getEffectiveDate(receipt);
  }

  private resolveReceiptDateTime(receipt: Receipt): Date | null {
    return this.receiptService.getEffectiveDateTime(receipt);
  }

  private getActiveSpendingDate(): { day: number; month: number; year: number } | null {
    const hovered = this.hoveredDay();
    if (hovered) {
      return {
        day: hovered.date.getDate(),
        month: hovered.month,
        year: hovered.year
      };
    }

    const selection = this.selectedDay();
    if (!selection) {
      return null;
    }

    return selection;
  }

  private getActiveSpendingRange(): { start: Date; end: Date } {
    const range = this.spendingTimeRange();
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    switch (range) {
      case '1d':
        return { start: today, end: today };
      case '1w':
        return {
          start: new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6),
          end: today
        };
      case '1m': {
        const selectedYear = this.receiptService.selectedYear();
        const selectedMonth = this.receiptService.selectedMonth();
        return {
          start: new Date(selectedYear, selectedMonth, 1),
          end: new Date(selectedYear, selectedMonth + 1, 0)
        };
      }
      case '3m':
        return {
          start: new Date(today.getFullYear(), today.getMonth() - 3, today.getDate()),
          end: today
        };
      case '1y':
        return {
          start: new Date(today.getFullYear() - 1, today.getMonth(), today.getDate()),
          end: today
        };
      case 'all':
        return {
          start: new Date(1900, 0, 1),
          end: today
        };
    }
  }

  private buildDonutSegmentPath(startAngle: number, endAngle: number): string {
    const outerRadius = 104;
    const innerRadius = 56;
    const largeArcFlag = endAngle - startAngle > 180 ? 1 : 0;
    const outerStart = this.polarToPiePoint(startAngle, outerRadius);
    const outerEnd = this.polarToPiePoint(endAngle, outerRadius);
    const innerEnd = this.polarToPiePoint(endAngle, innerRadius);
    const innerStart = this.polarToPiePoint(startAngle, innerRadius);

    return [
      `M ${outerStart.x} ${outerStart.y}`,
      `A ${outerRadius} ${outerRadius} 0 ${largeArcFlag} 1 ${outerEnd.x} ${outerEnd.y}`,
      `L ${innerEnd.x} ${innerEnd.y}`,
      `A ${innerRadius} ${innerRadius} 0 ${largeArcFlag} 0 ${innerStart.x} ${innerStart.y}`,
      'Z'
    ].join(' ');
  }

  private polarToPiePoint(angle: number, radius: number): { x: number; y: number } {
    const radians = (angle - 90) * Math.PI / 180;
    return {
      x: Number((120 + radius * Math.cos(radians)).toFixed(3)),
      y: Number((120 + radius * Math.sin(radians)).toFixed(3))
    };
  }

  private formatDateLabel(date: Date): string {
    return date.toLocaleDateString('en-US', {
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  }

  private formatSpendingPointLabel(point: TimeRangeDayPoint): string {
    if (this.spendingTimeRange() === '1d') {
      return point.date.toLocaleString('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: 'numeric'
      });
    }

    return this.formatDateLabel(point.date);
  }

  private getMonthKey(year: number, month: number): string {
    return `${year}-${String(month + 1).padStart(2, '0')}`;
  }

  @HostListener('document:click', ['$event'])
  closeOnOutsideClick(event: Event) {
    if (!this.host.nativeElement.contains(event.target as Node)) {
      this.menuOpen.set(false);
    }
  }

  openShareModal(): void {
    this.shareError.set(null);
    this.shareLink.set(null);
    this.shareCopied.set(false);
    this.showShareModal.set(true);
  }

  closeShareModal(): void {
    this.showShareModal.set(false);
  }

  async createShareLink(): Promise<void> {
    this.shareError.set(null);
    this.shareCopied.set(false);

    if (this.isCreatingShareLink()) {
      return;
    }

    if (this.shareIncludeName() && !this.shareOwnerName().trim()) {
      this.shareError.set('Please enter the name you want to share.');
      return;
    }

    if (this.shareIncludeEmail()) {
      const email = this.shareOwnerEmail().trim();
      if (!email) {
        this.shareError.set('Please enter the email you want to share.');
        return;
      }
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        this.shareError.set('Please enter a valid email address.');
        return;
      }
    }

    const dailyData = this.dailySpendingData().map(day => ({ ...day }));
    this.isCreatingShareLink.set(true);

    try {
      const share = await this.shareService.createGraphShare({
        month: this.receiptService.selectedMonth(),
        year: this.receiptService.selectedYear(),
        monthLabel: this.selectedMonthLabel(),
        totalSpend: this.selectedMonthSpend(),
        dailyData,
        includeName: this.shareIncludeName(),
        includeEmail: this.shareIncludeEmail(),
        ownerName: this.shareIncludeName() ? this.shareOwnerName().trim() : undefined,
        ownerEmail: this.shareIncludeEmail() ? this.shareOwnerEmail().trim() : undefined
      });

      this.shareLink.set(this.buildShareUrl(share.id));
    } catch (error: any) {
      if (error?.code === 'permission-denied') {
        this.shareError.set('Sharing is blocked by your Firestore security rules. Please deploy the latest rules and try again.');
      } else {
        const message = error?.message ?? 'Unable to create share link right now.';
        this.shareError.set(message);
      }
    } finally {
      this.isCreatingShareLink.set(false);
    }
  }

  async copyShareLink(): Promise<void> {
    const link = this.shareLink();
    if (!link) {
      return;
    }

    try {
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (nav?.clipboard?.writeText) {
        await nav.clipboard.writeText(link);
      } else if (typeof document !== 'undefined') {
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
      setTimeout(() => this.shareCopied.set(false), 3000);
    } catch (error) {
      console.error('Failed to copy share link', error);
    }
  }

  onShareLinkInputClick(event: Event): void {
    const target = event.target as HTMLInputElement | null;
    if (target?.select) {
      target.select();
    }
  }

  private buildShareUrl(shareId: string): string {
    if (typeof window !== 'undefined') {
      return `${window.location.origin}/share/${shareId}`;
    }
    return `/share/${shareId}`;
  }
}
