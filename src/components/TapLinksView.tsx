import { FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  Check,
  CheckCircle2,
  Clock,
  Copy,
  ExternalLink,
  KeyRound,
  Link2,
  Loader2,
  RefreshCw,
  Send,
  Trash2,
  Wallet,
  XCircle,
} from 'lucide-react';
import { PublicAppConfig } from '../lib/adNetworks';
import {
  buildTapLinkTelegramDirectLink,
  haptic,
  openTelegramShareUrl,
  TelegramContextInfo,
} from '../lib/telegram';

export interface SavedTapLinkItem {
  id: string;
  code: string;
  title: string;
  destination_url: string;
  destination_host: string;
  required_ads?: number;
  clicks: number;
  unlocks: number;
  short_url: string;
  telegram_url: string;
  web_url: string;
  created_at: string;
}

type PayoutMethod = 'upi' | 'usdt_ton' | 'telegram_stars';

interface CreatorPayoutStats {
  total_links: number;
  total_views: number;
  verified_ad_views: number;
  total_earned_usd: number;
  paid_usd: number;
  pending_usd: number;
  available_usd: number;
  has_pending: boolean;
}

interface CreatorPayoutItem {
  id: string;
  method: PayoutMethod;
  destination: string;
  amount_usd: number;
  views_snapshot: number;
  status: 'pending' | 'paid' | 'rejected';
  admin_note: string;
  created_at: string;
  updated_at: string;
}

interface TapLinksViewProps {
  appConfig: PublicAppConfig;
  tgContext: TelegramContextInfo;
  onPreviewCode: (code: string) => void;
}

const MY_TAPLINKS_STORAGE_KEY = 'reelcraft_my_taplinks_v1';
const CREATOR_REF_STORAGE_KEY = 'reelcraft_creator_ref_v1';

function readSavedLinks(): SavedTapLinkItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(MY_TAPLINKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedTapLinkItem[]).slice(0, 60) : [];
  } catch {
    return [];
  }
}

function writeSavedLinks(items: SavedTapLinkItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MY_TAPLINKS_STORAGE_KEY, JSON.stringify(items.slice(0, 60)));
  } catch {
    // Ignore storage quota errors
  }
}

function getOrCreateLocalCreatorRef(): string {
  if (typeof window === 'undefined') return '';
  try {
    const existing = window.localStorage.getItem(CREATOR_REF_STORAGE_KEY);
    if (existing && /^[a-zA-Z0-9_-]{8,64}$/.test(existing)) return existing;
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const hex = Array.from(bytes)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
    const created = `web_${hex}`;
    window.localStorage.setItem(CREATOR_REF_STORAGE_KEY, created);
    return created;
  } catch {
    return '';
  }
}

function formatMethodLabel(method: PayoutMethod): string {
  if (method === 'upi') return 'UPI';
  if (method === 'usdt_ton') return 'USDT (TON)';
  return 'Telegram Stars';
}

function getNextMonthlyPayoutLabel(): string {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const target = now.getDate() <= 10 ? new Date(year, month, 10) : new Date(year, month + 1, 10);
  return target.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function TapLinksView({ appConfig, tgContext, onPreviewCode }: TapLinksViewProps) {
  const [activeSubTab, setActiveSubTab] = useState<'links' | 'payouts'>('links');

  const [urlInput, setUrlInput] = useState('');
  const [titleInput, setTitleInput] = useState('');
  const [aliasInput, setAliasInput] = useState('');
  const [requiredAdsChoice, setRequiredAdsChoice] = useState<1 | 2>(1);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [createdLink, setCreatedLink] = useState<SavedTapLinkItem | null>(null);
  const [myLinks, setMyLinks] = useState<SavedTapLinkItem[]>(() => readSavedLinks());
  const [syncingStats, setSyncingStats] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  // Creator stats & payouts state
  const [cpmUsd, setCpmUsd] = useState<number>(() => appConfig.taplinks_cpm_usd ?? 1.5);
  const [minPayoutUsd, setMinPayoutUsd] = useState<number>(5);
  const [payoutDay, setPayoutDay] = useState<number>(10);
  const [creatorStats, setCreatorStats] = useState<CreatorPayoutStats>({
    total_links: 0,
    total_views: 0,
    verified_ad_views: 0,
    total_earned_usd: 0,
    paid_usd: 0,
    pending_usd: 0,
    available_usd: 0,
    has_pending: false,
  });
  const [payoutHistory, setPayoutHistory] = useState<CreatorPayoutItem[]>([]);

  // Request payout form state
  const [payoutMethod, setPayoutMethod] = useState<PayoutMethod>('upi');
  const [payoutDestination, setPayoutDestination] = useState('');
  const [payoutAmount, setPayoutAmount] = useState('');
  const [payoutSubmitting, setPayoutSubmitting] = useState(false);
  const [payoutFeedback, setPayoutFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const localCreatorRef = useMemo(() => getOrCreateLocalCreatorRef(), []);
  const effectiveCreatorRef = tgContext.userId ? `tg_${tgContext.userId}` : localCreatorRef;
  const effectiveCreatorName = tgContext.username
    ? tgContext.username.startsWith('@')
      ? tgContext.username
      : `@${tgContext.username}`
    : tgContext.userId
      ? `TG ${tgContext.userId}`
      : 'Creator';

  const hasBotDirectLinks = Boolean(appConfig.telegram_bot_username.trim());
  const nextPayoutDateLabel = useMemo(() => getNextMonthlyPayoutLabel(), []);

  useEffect(() => {
    if (typeof appConfig.taplinks_cpm_usd === 'number' && appConfig.taplinks_cpm_usd > 0) {
      setCpmUsd(appConfig.taplinks_cpm_usd);
    }
  }, [appConfig.taplinks_cpm_usd]);

  // Pre-fill Telegram username when switching to Telegram Stars payout
  useEffect(() => {
    if (payoutMethod === 'telegram_stars' && !payoutDestination.trim() && tgContext.username) {
      const clean = tgContext.username.replace(/^@+/, '');
      if (clean && !clean.includes(' ')) {
        setPayoutDestination(`@${clean}`);
      }
    }
  }, [payoutMethod, payoutDestination, tgContext.username]);

  const resolveTelegramUrl = useCallback(
    (item: SavedTapLinkItem) => {
      if (item.telegram_url) return item.telegram_url;
      if (appConfig.telegram_bot_username.trim()) {
        return buildTapLinkTelegramDirectLink(
          appConfig.telegram_bot_username,
          appConfig.telegram_miniapp_short_name,
          item.code
        );
      }
      return '';
    },
    [appConfig.telegram_bot_username, appConfig.telegram_miniapp_short_name]
  );

  const resolveWebUrl = useCallback((item: SavedTapLinkItem) => {
    if (item.web_url) return item.web_url;
    if (typeof window !== 'undefined') {
      return `${window.location.origin}/l/${encodeURIComponent(item.code)}`;
    }
    return `/l/${encodeURIComponent(item.code)}`;
  }, []);

  const syncLiveStatsAndPayouts = useCallback(
    async (localItems: SavedTapLinkItem[]) => {
      setSyncingStats(true);
      try {
        const headers: Record<string, string> = {};
        if (tgContext.initData) {
          headers['X-Telegram-Init-Data'] = tgContext.initData;
        }

        const linkQuery = new URLSearchParams();
        if (effectiveCreatorRef) linkQuery.set('creator_ref', effectiveCreatorRef);
        if (localItems.length > 0) {
          linkQuery.set('codes', localItems.map((i) => i.code).join(','));
        }

        const payoutQuery = new URLSearchParams();
        if (effectiveCreatorRef) payoutQuery.set('creator_ref', effectiveCreatorRef);

        const [linksRes, payoutsRes] = await Promise.all([
          fetch(`/api/taplinks?${linkQuery.toString()}`, { cache: 'no-store', headers }),
          fetch(`/api/taplinks-payouts?${payoutQuery.toString()}`, { cache: 'no-store', headers }),
        ]);

        if (linksRes.ok) {
          const data = (await linksRes.json()) as {
            ok?: boolean;
            cpm_usd?: number;
            links?: SavedTapLinkItem[];
          };
          if (typeof data.cpm_usd === 'number' && data.cpm_usd > 0) {
            setCpmUsd(data.cpm_usd);
          }
          if (data.ok && Array.isArray(data.links)) {
            setMyLinks((prev) => {
              const byCode = new Map<string, SavedTapLinkItem>();
              for (const existing of prev) byCode.set(existing.code, existing);
              for (const fresh of data.links!) byCode.set(fresh.code, fresh);
              const merged = Array.from(byCode.values())
                .sort(
                  (a, b) =>
                    new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
                )
                .slice(0, 60);
              writeSavedLinks(merged);
              return merged;
            });
          }
        }

        if (payoutsRes.ok) {
          const pData = (await payoutsRes.json()) as {
            ok?: boolean;
            cpm_usd?: number;
            min_payout_usd?: number;
            payout_day?: number;
            stats?: CreatorPayoutStats;
            payouts?: CreatorPayoutItem[];
          };
          if (typeof pData.cpm_usd === 'number' && pData.cpm_usd > 0) setCpmUsd(pData.cpm_usd);
          if (typeof pData.min_payout_usd === 'number') setMinPayoutUsd(pData.min_payout_usd);
          if (typeof pData.payout_day === 'number') setPayoutDay(pData.payout_day);
          if (pData.stats) {
            setCreatorStats(pData.stats);
            if (pData.stats.available_usd >= (pData.min_payout_usd ?? 5)) {
              setPayoutAmount((curr) => curr || pData.stats!.available_usd.toFixed(2));
            }
          }
          if (Array.isArray(pData.payouts)) {
            setPayoutHistory(pData.payouts);
          }
        }
      } catch {
        // Ignore transient network errors
      } finally {
        setSyncingStats(false);
      }
    },
    [effectiveCreatorRef, tgContext.initData]
  );

  useEffect(() => {
    void syncLiveStatsAndPayouts(readSavedLinks());
  }, [syncLiveStatsAndPayouts]);

  const copyText = async (text: string, key: string) => {
    haptic('light');
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      window.setTimeout(() => {
        setCopiedId((curr) => (curr === key ? null : curr));
      }, 1800);
    } catch {
      // Clipboard blocked in restricted iframe
    }
  };

  const handleShareLink = (item: SavedTapLinkItem) => {
    haptic('light');
    const bestUrl = resolveTelegramUrl(item) || resolveWebUrl(item);
    const shareText = item.title ? `${item.title}` : 'Open link';
    const openedTg = openTelegramShareUrl(bestUrl, shareText);
    if (!openedTg) {
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        navigator.share({ title: shareText, url: bestUrl }).catch(() => {
          void copyText(bestUrl, `share-${item.code}`);
        });
      } else {
        void copyText(bestUrl, `share-${item.code}`);
      }
    }
  };

  const handleCreate = async (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!urlInput.trim()) {
      setFormError('Paste a destination URL first.');
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/taplinks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: urlInput.trim(),
          title: titleInput.trim(),
          alias: aliasInput.trim(),
          required_ads: requiredAdsChoice,
          initData: tgContext.initData,
          creator_ref: effectiveCreatorRef,
          creator_name: effectiveCreatorName,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        link?: SavedTapLinkItem;
        error?: string;
      };

      if (!res.ok || !data.ok || !data.link) {
        setFormError(data.error || 'Could not create TapLink. Please check the URL and try again.');
        return;
      }

      haptic('success');
      const fresh = data.link;
      setCreatedLink(fresh);
      setMyLinks((prev) => {
        const next = [fresh, ...prev.filter((item) => item.code !== fresh.code)].slice(0, 60);
        writeSavedLinks(next);
        return next;
      });
      setCreatorStats((prev) => ({ ...prev, total_links: prev.total_links + 1 }));
      setUrlInput('');
      setTitleInput('');
      setAliasInput('');
    } catch {
      setFormError('Network error while creating your link. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleRemoveFromHistory = (code: string) => {
    haptic('light');
    setMyLinks((prev) => {
      const next = prev.filter((item) => item.code !== code);
      writeSavedLinks(next);
      return next;
    });
    if (createdLink?.code === code) {
      setCreatedLink(null);
    }
  };

  const handleRequestPayout = async (e: FormEvent) => {
    e.preventDefault();
    setPayoutFeedback(null);

    if (!payoutDestination.trim()) {
      setPayoutFeedback({ ok: false, text: 'Enter your payout address or ID first.' });
      return;
    }

    setPayoutSubmitting(true);
    try {
      const res = await fetch('/api/taplinks-payouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          initData: tgContext.initData,
          creator_ref: effectiveCreatorRef,
          creator_name: effectiveCreatorName,
          method: payoutMethod,
          destination: payoutDestination.trim(),
          amount_usd: payoutAmount.trim() ? Number.parseFloat(payoutAmount) : undefined,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        error?: string;
        stats?: CreatorPayoutStats;
        payouts?: CreatorPayoutItem[];
      };

      if (!res.ok || !data.ok) {
        setPayoutFeedback({
          ok: false,
          text: data.error || 'Could not submit payout request. Please check your details.',
        });
        return;
      }

      haptic('success');
      if (data.stats) setCreatorStats(data.stats);
      if (Array.isArray(data.payouts)) setPayoutHistory(data.payouts);
      setPayoutDestination('');
      setPayoutAmount('');
      setPayoutFeedback({
        ok: true,
        text:
          data.message ||
          `Payout request submitted! Approved payouts are paid on the ${payoutDay}th of every month.`,
      });
    } catch {
      setPayoutFeedback({
        ok: false,
        text: 'Network error while submitting payout request. Please try again.',
      });
    } finally {
      setPayoutSubmitting(false);
    }
  };

  // Display highest real count between server-synced creator aggregate and local link list
  const localClicksSum = myLinks.reduce((sum, item) => sum + (item.clicks || 0), 0);
  const localUnlocksSum = myLinks.reduce((sum, item) => sum + (item.unlocks || 0), 0);
  const displayTotalViews = Math.max(creatorStats.total_views, localClicksSum);
  const displayAdViews = Math.max(creatorStats.verified_ad_views, localUnlocksSum);
  const displayAvailableUsd = creatorStats.available_usd;
  const thresholdProgressPct = Math.min(
    100,
    Math.round((displayAvailableUsd / Math.max(1, minPayoutUsd)) * 100)
  );
  const canRequestPayout =
    displayAvailableUsd >= minPayoutUsd && !creatorStats.has_pending && !payoutSubmitting;

  const destinationMeta =
    payoutMethod === 'upi'
      ? {
          label: 'UPI ID',
          placeholder: 'yourname@okaxis or 9876543210@ybl',
          hint: 'Supports GPay, PhonePe, Paytm, and BHIM UPI IDs (paid in INR equivalent).',
        }
      : payoutMethod === 'usdt_ton'
        ? {
            label: 'USDT (TON) Wallet Address',
            placeholder: 'UQ... or EQ... TON wallet address',
            hint: 'Enter your TON network wallet address supporting USDT (Tonkeeper, MyTonWallet, or Telegram Wallet).',
          }
        : {
            label: 'Telegram @Username',
            placeholder: '@yourusername',
            hint: 'Enter the exact Telegram @username where you want to receive Telegram Stars.',
          };

  return (
    <main className="flex-1 max-w-4xl w-full mx-auto px-4 sm:px-6 pt-5 pb-24 md:py-8 space-y-6">
      {/* Header + Segmented View Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-white">TapLinks</h1>
          <p className="text-sm text-zinc-400 mt-1">
            Shorten links, track live audience views, and withdraw earnings every month on the {payoutDay}th.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div
            role="tablist"
            aria-label="TapLinks sections"
            className="grid grid-cols-2 p-1 rounded-xl bg-[#111114] border border-white/10"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeSubTab === 'links'}
              onClick={() => {
                haptic('light');
                setActiveSubTab('links');
              }}
              className={`min-h-[38px] px-4 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors ${
                activeSubTab === 'links'
                  ? 'bg-white text-[#08080A]'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              Links &amp; Stats
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeSubTab === 'payouts'}
              onClick={() => {
                haptic('light');
                setActiveSubTab('payouts');
              }}
              className={`min-h-[38px] px-4 text-xs font-semibold rounded-lg whitespace-nowrap transition-colors ${
                activeSubTab === 'payouts'
                  ? 'bg-amber-400 text-[#08080A]'
                  : 'text-zinc-400 hover:text-white'
              }`}
            >
              Payouts
            </button>
          </div>

          <button
            type="button"
            onClick={() => syncLiveStatsAndPayouts(myLinks)}
            disabled={syncingStats}
            aria-label="Refresh stats"
            className="min-h-[44px] min-w-[44px] rounded-xl bg-[#111114] border border-white/10 text-zinc-300 hover:text-white flex items-center justify-center transition"
          >
            <RefreshCw className={`w-4 h-4 ${syncingStats ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Live Creator Stats Strip (4-column KPI bar) */}
      <section
        aria-label="Creator statistics"
        className="grid grid-cols-2 lg:grid-cols-4 gap-3"
      >
        <div className="rounded-2xl bg-[#111114] border border-white/10 p-4">
          <p className="text-xs text-zinc-400">Total Views</p>
          <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-white">
            {displayTotalViews.toLocaleString()}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">All link taps</p>
        </div>

        <div className="rounded-2xl bg-[#111114] border border-white/10 p-4">
          <p className="text-xs text-zinc-400">Verified Ad Views</p>
          <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-white">
            {displayAdViews.toLocaleString()}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">Completed unlocks</p>
        </div>

        <div className="rounded-2xl bg-[#111114] border border-white/10 p-4">
          <p className="text-xs text-zinc-400">Available Balance</p>
          <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-amber-400">
            ${displayAvailableUsd.toFixed(2)}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">
            Min payout ${minPayoutUsd.toFixed(2)}
          </p>
        </div>

        <div className="rounded-2xl bg-[#111114] border border-white/10 p-4">
          <p className="text-xs text-zinc-400">Payout Rate</p>
          <p className="mt-1.5 text-2xl font-bold font-mono tabular-nums text-emerald-400">
            ${cpmUsd.toFixed(2)}
          </p>
          <p className="mt-1 text-[11px] text-zinc-500">Per 1,000 ad views</p>
        </div>
      </section>

      {/* TAB 1: LINKS & PER-LINK STATS */}
      {activeSubTab === 'links' && (
        <>
          {/* Shortener Composer */}
          <form
            onSubmit={handleCreate}
            className="rounded-2xl bg-[#111114] border border-white/10 p-5 sm:p-6 space-y-4"
          >
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-zinc-300">Destination URL</span>
              <div className="relative">
                <Link2 className="w-4 h-4 text-zinc-500 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://example.com/your-pack-or-channel"
                  className="w-full min-h-[48px] pl-10 pr-3.5 text-sm rounded-xl bg-[#08080A] border border-white/15 text-white placeholder:text-zinc-500 focus:outline-none focus:border-amber-400/70"
                />
              </div>
            </label>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-zinc-400">Link Title (optional)</span>
                <input
                  type="text"
                  maxLength={90}
                  value={titleInput}
                  onChange={(e) => setTitleInput(e.target.value)}
                  placeholder="e.g. Free Presets Pack"
                  className="w-full min-h-[44px] px-3.5 text-sm rounded-xl bg-[#08080A] border border-white/10 text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/35"
                />
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-zinc-400">Custom Alias (optional)</span>
                <input
                  type="text"
                  maxLength={32}
                  autoCapitalize="none"
                  spellCheck={false}
                  value={aliasInput}
                  onChange={(e) =>
                    setAliasInput(e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''))
                  }
                  placeholder="e.g. viral-pack"
                  className="w-full min-h-[44px] px-3.5 text-sm font-mono rounded-xl bg-[#08080A] border border-white/10 text-white placeholder:text-zinc-600 focus:outline-none focus:border-white/35"
                />
              </label>
            </div>

            <div className="space-y-1.5">
              <span className="text-xs font-medium text-zinc-400 block">Ads Required to Unlock</span>
              <div className="grid grid-cols-2 gap-2">
                {(
                  [
                    { value: 1 as const, label: '1 Ad (Standard)' },
                    { value: 2 as const, label: '2 Ads (Double Ad)' },
                  ]
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      haptic('light');
                      setRequiredAdsChoice(opt.value);
                    }}
                    className={`min-h-[44px] px-3 text-xs font-semibold rounded-xl border transition ${
                      requiredAdsChoice === opt.value
                        ? 'bg-white text-[#08080A] border-white'
                        : 'bg-[#08080A] text-zinc-300 border-white/10 hover:border-white/25'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {formError && (
              <p className="text-xs text-red-200 bg-red-500/10 border border-red-500/25 rounded-xl px-3.5 py-2.5">
                {formError}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="text-xs text-zinc-500">
                Supports https:// websites, Drive links, Telegram channels, and store pages.
              </p>
              <button
                type="submit"
                disabled={submitting}
                className="w-full sm:w-auto min-h-[46px] px-6 py-2.5 text-sm font-semibold rounded-xl bg-amber-400 text-[#08080A] hover:bg-amber-300 active:scale-[0.99] disabled:opacity-50 flex items-center justify-center gap-2 transition"
              >
                {submitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Link2 className="w-4 h-4" />
                )}
                <span>{submitting ? 'Creating...' : 'Create TapLink'}</span>
              </button>
            </div>
          </form>

          {/* Newly Created Link Result */}
          {createdLink && (
            <section className="rounded-2xl bg-[#111114] border border-amber-400/35 p-5 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-amber-400">
                    TapLink Ready · {(createdLink.required_ads || 1) > 1 ? `${createdLink.required_ads} Ads Unlock` : '1 Ad Unlock'}
                  </p>
                  <h2 className="text-base font-semibold text-white truncate mt-0.5">
                    {createdLink.title}
                  </h2>
                  <p className="text-xs text-zinc-400 truncate mt-0.5">
                    Destination: {createdLink.destination_host}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onPreviewCode(createdLink.code)}
                  className="min-h-[38px] px-3 text-xs font-medium rounded-xl bg-white/[0.06] border border-white/10 text-zinc-200 hover:text-white flex items-center gap-1.5 shrink-0 transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  <span>Preview</span>
                </button>
              </div>

              <div className="space-y-2.5">
                {resolveTelegramUrl(createdLink) && (
                  <div className="rounded-xl bg-[#08080A] border border-white/10 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                    <div className="min-w-0">
                      <span className="text-[11px] font-medium text-amber-300 block">
                        Telegram Direct Link (Best for Channels &amp; Ads)
                      </span>
                      <p className="text-xs font-mono text-white truncate mt-0.5">
                        {resolveTelegramUrl(createdLink)}
                      </p>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() =>
                          copyText(resolveTelegramUrl(createdLink), `new-tg-${createdLink.code}`)
                        }
                        className="min-h-[38px] px-3.5 text-xs font-semibold rounded-lg bg-white text-[#08080A] hover:bg-zinc-200 flex items-center gap-1.5 transition"
                      >
                        {copiedId === `new-tg-${createdLink.code}` ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            <span>Copied</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            <span>Copy</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleShareLink(createdLink)}
                        className="min-h-[38px] px-3 text-xs font-semibold rounded-lg bg-white/[0.08] border border-white/10 text-white hover:bg-white/[0.14] flex items-center gap-1.5 transition"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>Share</span>
                      </button>
                    </div>
                  </div>
                )}

                <div className="rounded-xl bg-[#08080A] border border-white/10 p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
                  <div className="min-w-0">
                    <span className="text-[11px] font-medium text-zinc-400 block">
                      Web Short Link
                    </span>
                    <p className="text-xs font-mono text-zinc-200 truncate mt-0.5">
                      {resolveWebUrl(createdLink)}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() =>
                        copyText(resolveWebUrl(createdLink), `new-web-${createdLink.code}`)
                      }
                      className="min-h-[38px] px-3.5 text-xs font-semibold rounded-lg bg-white/[0.08] border border-white/10 text-white hover:bg-white/[0.14] flex items-center gap-1.5 transition"
                    >
                      {copiedId === `new-web-${createdLink.code}` ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          <span>Copy</span>
                        </>
                      )}
                    </button>
                    {!hasBotDirectLinks && (
                      <button
                        type="button"
                        onClick={() => handleShareLink(createdLink)}
                        className="min-h-[38px] px-3 text-xs font-semibold rounded-lg bg-white text-[#08080A] hover:bg-zinc-200 flex items-center gap-1.5 transition"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span>Share</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Your TapLinks & Per-Link Performance */}
          <section className="space-y-3">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-sm font-semibold text-white">
                Your TapLinks ({myLinks.length})
              </h2>
              <button
                type="button"
                onClick={() => setActiveSubTab('payouts')}
                className="text-xs font-semibold text-amber-400 hover:text-amber-300 transition"
              >
                Request Payout →
              </button>
            </div>

            {myLinks.length === 0 ? (
              <div className="rounded-2xl bg-[#111114] border border-white/10 p-8 text-center space-y-1.5">
                <p className="text-sm font-medium text-zinc-200">No TapLinks yet</p>
                <p className="text-xs text-zinc-500">
                  Paste your first destination URL above to start tracking views and earning.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {myLinks.map((item) => {
                  const primaryUrl = resolveTelegramUrl(item) || resolveWebUrl(item);
                  const copyKey = `list-${item.code}`;
                  const linkEstUsd = ((item.unlocks || 0) / 1000) * cpmUsd;
                  return (
                    <article
                      key={item.code}
                      className="rounded-2xl bg-[#111114] border border-white/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3.5"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2 min-w-0">
                          <h3 className="text-sm font-semibold text-white truncate">
                            {item.title}
                          </h3>
                          <span className="text-[11px] font-mono text-zinc-500 shrink-0">
                            /{item.code}
                          </span>
                          {(item.required_ads || 1) > 1 && (
                            <span className="text-[11px] font-mono text-amber-400 shrink-0">
                              · {item.required_ads} Ads
                            </span>
                          )}
                        </div>
                        <p className="text-xs text-zinc-400 truncate">
                          {item.destination_host}
                        </p>
                        <p className="text-[11px] font-mono text-zinc-500 truncate">
                          {primaryUrl}
                        </p>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-4 shrink-0 pt-2.5 sm:pt-0 border-t sm:border-t-0 border-white/5">
                        <div className="flex items-center gap-4 text-xs font-mono tabular-nums">
                          <div>
                            <span className="text-zinc-500 block text-[10px]">Views</span>
                            <span className="text-white font-semibold">
                              {(item.clicks || 0).toLocaleString()}
                            </span>
                          </div>
                          <div>
                            <span className="text-zinc-500 block text-[10px]">Ad Views</span>
                            <span className="text-white font-semibold">
                              {(item.unlocks || 0).toLocaleString()}
                            </span>
                          </div>
                          <div>
                            <span className="text-zinc-500 block text-[10px]">Earned</span>
                            <span className="text-amber-400 font-semibold">
                              ${linkEstUsd.toFixed(2)}
                            </span>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => copyText(primaryUrl, copyKey)}
                            className="min-h-[38px] px-3 text-xs font-semibold rounded-lg bg-white text-[#08080A] hover:bg-zinc-200 flex items-center gap-1.5 transition"
                          >
                            {copiedId === copyKey ? (
                              <>
                                <Check className="w-3.5 h-3.5" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3.5 h-3.5" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => handleShareLink(item)}
                            aria-label={`Share ${item.title}`}
                            className="min-h-[38px] min-w-[38px] rounded-lg bg-white/[0.06] border border-white/10 text-zinc-200 hover:text-white flex items-center justify-center transition"
                          >
                            <Send className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onPreviewCode(item.code)}
                            aria-label={`Preview ${item.title}`}
                            className="min-h-[38px] min-w-[38px] rounded-lg bg-white/[0.06] border border-white/10 text-zinc-200 hover:text-white flex items-center justify-center transition"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveFromHistory(item.code)}
                            aria-label={`Remove ${item.title} from local list`}
                            className="min-h-[38px] min-w-[38px] rounded-lg bg-white/[0.04] border border-white/10 text-zinc-500 hover:text-red-300 flex items-center justify-center transition"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Quiet Verified Developer API Note */}
          <div className="rounded-2xl bg-[#111114] border border-white/10 p-4 flex items-start gap-3 text-xs text-zinc-400">
            <KeyRound className="w-4 h-4 text-zinc-300 shrink-0 mt-0.5" />
            <p className="leading-relaxed">
              <strong className="text-zinc-200 font-semibold">
                Need bulk shortening or Mini App API access?
              </strong>{' '}
              Developer API keys are issued directly after manual verification by the{' '}
              {appConfig.site_name} admin.
            </p>
          </div>
        </>
      )}

      {/* TAB 2: EARNINGS & PAYOUT REQUESTS */}
      {activeSubTab === 'payouts' && (
        <div className="space-y-6">
          {/* Balance Breakdown & Monthly Payout Schedule */}
          <section className="rounded-2xl bg-[#111114] border border-white/10 p-5 sm:p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <h2 className="text-base font-semibold text-white">Earnings &amp; Schedule</h2>
                <p className="text-xs text-zinc-400 mt-1 flex items-center gap-1.5">
                  <Calendar className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                  <span>
                    Paid every month on the <strong className="text-zinc-200">{payoutDay}th</strong>{' '}
                    (Next payout: {nextPayoutDateLabel}) · Minimum withdrawal{' '}
                    <strong className="text-zinc-200">${minPayoutUsd.toFixed(2)}</strong>
                  </span>
                </p>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-3 pt-1 border-t border-white/10">
              <div className="pt-3">
                <span className="text-[11px] text-zinc-400 block">Available</span>
                <span className="text-lg sm:text-xl font-bold font-mono tabular-nums text-amber-400">
                  ${displayAvailableUsd.toFixed(2)}
                </span>
              </div>
              <div className="pt-3">
                <span className="text-[11px] text-zinc-400 block">Pending ({payoutDay}th)</span>
                <span className="text-lg sm:text-xl font-bold font-mono tabular-nums text-white">
                  ${creatorStats.pending_usd.toFixed(2)}
                </span>
              </div>
              <div className="pt-3">
                <span className="text-[11px] text-zinc-400 block">Total Paid</span>
                <span className="text-lg sm:text-xl font-bold font-mono tabular-nums text-emerald-400">
                  ${creatorStats.paid_usd.toFixed(2)}
                </span>
              </div>
            </div>

            {/* Minimum Payout Progress Bar */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-mono tabular-nums">
                <span className="text-zinc-400">Progress to ${minPayoutUsd.toFixed(2)} minimum</span>
                <span className="text-white font-semibold">
                  ${Math.min(displayAvailableUsd, minPayoutUsd).toFixed(2)} / $
                  {minPayoutUsd.toFixed(2)} ({thresholdProgressPct}%)
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-white/10 overflow-hidden">
                <div
                  className="h-full bg-amber-400 transition-all duration-300"
                  style={{ width: `${thresholdProgressPct}%` }}
                />
              </div>
            </div>
          </section>

          {/* Request Payout Form */}
          <form
            onSubmit={handleRequestPayout}
            className="rounded-2xl bg-[#111114] border border-white/10 p-5 sm:p-6 space-y-5"
          >
            <div>
              <h2 className="text-base font-semibold text-white flex items-center gap-2">
                <Wallet className="w-4 h-4 text-amber-400" />
                <span>Request Payout</span>
              </h2>
              <p className="text-xs text-zinc-400 mt-1">
                Choose UPI, USDT (TON), or Telegram Stars. Verified requests are settled on the {payoutDay}th of each month.
              </p>
            </div>

            {/* Payment Method Selector */}
            <div className="space-y-2">
              <span className="text-xs font-medium text-zinc-300 block">Payout Method</span>
              <div className="grid grid-cols-3 gap-2">
                {(
                  [
                    { id: 'upi', label: 'UPI ID' },
                    { id: 'usdt_ton', label: 'USDT (TON)' },
                    { id: 'telegram_stars', label: 'Stars' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      haptic('light');
                      setPayoutMethod(opt.id);
                      setPayoutDestination('');
                      setPayoutFeedback(null);
                    }}
                    className={`min-h-[44px] px-3 text-xs font-semibold rounded-xl border whitespace-nowrap transition ${
                      payoutMethod === opt.id
                        ? 'bg-white text-[#08080A] border-white'
                        : 'bg-[#08080A] text-zinc-300 border-white/10 hover:border-white/25'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <label className="sm:col-span-2 block space-y-1.5">
                <span className="text-xs font-medium text-zinc-300">{destinationMeta.label}</span>
                <input
                  type="text"
                  required
                  autoCapitalize="none"
                  spellCheck={false}
                  value={payoutDestination}
                  onChange={(e) => setPayoutDestination(e.target.value)}
                  placeholder={destinationMeta.placeholder}
                  className="w-full min-h-[46px] px-3.5 text-sm font-mono rounded-xl bg-[#08080A] border border-white/15 text-white placeholder:text-zinc-600 focus:outline-none focus:border-amber-400/70"
                />
                <span className="text-[11px] text-zinc-500 block">{destinationMeta.hint}</span>
              </label>

              <label className="block space-y-1.5">
                <span className="text-xs font-medium text-zinc-300">Amount (USD)</span>
                <input
                  type="number"
                  step="0.01"
                  min={minPayoutUsd}
                  max={Math.max(minPayoutUsd, displayAvailableUsd)}
                  value={payoutAmount}
                  onChange={(e) => setPayoutAmount(e.target.value)}
                  placeholder={Math.max(minPayoutUsd, displayAvailableUsd).toFixed(2)}
                  className="w-full min-h-[46px] px-3.5 text-sm font-mono tabular-nums rounded-xl bg-[#08080A] border border-white/15 text-white placeholder:text-zinc-600 focus:outline-none focus:border-amber-400/70"
                />
                <span className="text-[11px] text-zinc-500 block">
                  Available: ${displayAvailableUsd.toFixed(2)}
                </span>
              </label>
            </div>

            {payoutFeedback && (
              <p
                className={`text-xs rounded-xl px-3.5 py-2.5 border ${
                  payoutFeedback.ok
                    ? 'text-emerald-200 bg-emerald-500/10 border-emerald-500/25'
                    : 'text-red-200 bg-red-500/10 border-red-500/25'
                }`}
              >
                {payoutFeedback.text}
              </p>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <p className="text-xs text-zinc-400">
                {creatorStats.has_pending
                  ? `You already have a pending payout scheduled for the ${payoutDay}th.`
                  : displayAvailableUsd < minPayoutUsd
                    ? `Earn $${(minPayoutUsd - displayAvailableUsd).toFixed(2)} more to unlock your $${minPayoutUsd.toFixed(2)} payout.`
                    : `Eligible now — will be included in the ${nextPayoutDateLabel} payout batch.`}
              </p>
              <button
                type="submit"
                disabled={!canRequestPayout}
                className="w-full sm:w-auto min-h-[46px] px-6 py-2.5 text-sm font-semibold rounded-xl bg-amber-400 text-[#08080A] hover:bg-amber-300 disabled:opacity-45 disabled:cursor-not-allowed flex items-center justify-center gap-2 transition"
              >
                {payoutSubmitting ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Wallet className="w-4 h-4" />
                )}
                <span>{payoutSubmitting ? 'Submitting...' : 'Submit Payout Request'}</span>
              </button>
            </div>
          </form>

          {/* Payout History */}
          <section className="space-y-3">
            <h2 className="text-sm font-semibold text-white">
              Payout History ({payoutHistory.length})
            </h2>

            {payoutHistory.length === 0 ? (
              <div className="rounded-2xl bg-[#111114] border border-white/10 p-6 text-center space-y-1">
                <p className="text-sm font-medium text-zinc-200">No payout requests yet</p>
                <p className="text-xs text-zinc-500">
                  Once your available balance reaches ${minPayoutUsd.toFixed(2)}, submit your UPI, USDT (TON), or Stars details above.
                </p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {payoutHistory.map((item) => (
                  <article
                    key={item.id}
                    className="rounded-2xl bg-[#111114] border border-white/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-bold font-mono tabular-nums text-white">
                          ${item.amount_usd.toFixed(2)}
                        </span>
                        <span className="text-zinc-500" aria-hidden="true">
                          ·
                        </span>
                        <span className="text-xs font-medium text-zinc-300">
                          {formatMethodLabel(item.method)}
                        </span>
                        <span className="text-zinc-500" aria-hidden="true">
                          ·
                        </span>
                        <span className="text-xs text-zinc-400">
                          {new Date(item.created_at).toLocaleDateString('en-US', {
                            month: 'short',
                            day: 'numeric',
                            year: 'numeric',
                          })}
                        </span>
                      </div>
                      <p className="text-xs font-mono text-zinc-400 truncate">
                        {item.destination}
                      </p>
                      {item.admin_note && (
                        <p className="text-xs text-zinc-400">Note: {item.admin_note}</p>
                      )}
                    </div>

                    <div className="shrink-0 flex items-center gap-1.5 text-xs font-semibold">
                      {item.status === 'paid' ? (
                        <span className="inline-flex items-center gap-1.5 text-emerald-400">
                          <CheckCircle2 className="w-4 h-4" />
                          <span>Paid</span>
                        </span>
                      ) : item.status === 'rejected' ? (
                        <span className="inline-flex items-center gap-1.5 text-red-400">
                          <XCircle className="w-4 h-4" />
                          <span>Rejected (Refunded to balance)</span>
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-amber-400">
                          <Clock className="w-4 h-4" />
                          <span>Pending · {payoutDay}th Payout</span>
                        </span>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        </div>
      )}
    </main>
  );
}
