import {
  CheckCircle2,
  Download,
  Loader2,
  PlayCircle,
  Send,
  Share2,
  X,
} from 'lucide-react';
import { ExportVideoResult } from '../lib/videoRenderer';

interface DownloadVideoModalProps {
  open: boolean;
  templateName: string;
  adProviderLabel: string;
  requiredAds: number;
  adsWatched: number;
  currentAdStep: number;
  isTelegram: boolean;
  awaitingAdConfirm: boolean;
  isRunningAd: boolean;
  isExporting: boolean;
  exportProgress: number;
  exportError: string | null;
  exportedVideo: ExportVideoResult | null;
  isSendingTelegram: boolean;
  isPreparingDownload: boolean;
  telegramSendStatus: { ok: boolean; message: string } | null;
  downloadNotice: string | null;
  nativeShareSupported: boolean;
  onConfirmWatchAd: () => void;
  onDirectDownload: () => void;
  onRetry: () => void;
  onCancelExport: () => void;
  onClose: () => void;
  onSendToTelegramChat: () => void;
  onNativeShare: () => void;
}

export function DownloadVideoModal({
  open,
  templateName,
  adProviderLabel,
  requiredAds,
  adsWatched,
  currentAdStep,
  isTelegram,
  awaitingAdConfirm,
  isRunningAd,
  isExporting,
  exportProgress,
  exportError,
  exportedVideo,
  isSendingTelegram,
  isPreparingDownload,
  telegramSendStatus,
  downloadNotice,
  nativeShareSupported,
  onConfirmWatchAd,
  onDirectDownload,
  onRetry,
  onCancelExport,
  onClose,
  onSendToTelegramChat,
  onNativeShare,
}: DownloadVideoModalProps) {
  if (!open) return null;

  const totalRequiredAds = Math.max(1, requiredAds || 1);
  const nextAdStep = Math.min(totalRequiredAds, Math.max(1, adsWatched + 1));

  const handleClose = () => {
    if (isExporting) {
      onCancelExport();
    }
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="download-video-title"
    >
      <div className="w-full sm:max-w-md rounded-t-3xl sm:rounded-2xl bg-[#111114] border-t sm:border border-white/15 p-5 sm:p-6 pb-safe space-y-5 shadow-2xl">
        {/* Sheet drag handle on mobile */}
        <div className="w-10 h-1 rounded-full bg-white/15 mx-auto sm:hidden -mt-1" />

        <div className="flex items-start justify-between gap-4">
          <div>
            <h2 id="download-video-title" className="text-lg font-bold text-white">
              Download Video
            </h2>
            <p className="text-xs font-mono text-zinc-400 mt-0.5">
              {templateName} · 720×1280 · 30fps MP4
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close download modal"
            className="min-h-[44px] min-w-[44px] -mr-2 -mt-2 flex items-center justify-center rounded-xl text-zinc-400 hover:text-white hover:bg-white/10 transition"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* State 0: Watch Ad to Download Gate */}
        {awaitingAdConfirm && !isRunningAd && !isExporting && !exportedVideo && (
          <div className="space-y-4">
            <div className="rounded-xl bg-[#08080A] border border-white/10 p-4 space-y-1.5">
              <p className="text-sm font-semibold text-white">
                {totalRequiredAds > 1
                  ? adsWatched > 0
                    ? `Ad ${adsWatched} of ${totalRequiredAds} complete — watch 1 more ad`
                    : `Watch ${totalRequiredAds} short ads to download`
                  : 'Watch a short ad to download'}
              </p>
              <p className="text-xs text-zinc-400 leading-relaxed">
                {totalRequiredAds > 1
                  ? adsWatched > 0
                    ? `Great! Watch the next quick ${adProviderLabel} ad (${nextAdStep} of ${totalRequiredAds}) to start preparing your free HD 9:16 MP4 video.`
                    : `Watch ${totalRequiredAds} quick ${adProviderLabel} ads to unlock your free HD 9:16 MP4 video. Your video will prepare right after Ad ${totalRequiredAds}.`
                  : `Watch a quick ${adProviderLabel} ad to unlock your free HD 9:16 MP4 video. Your video will be ready right after the ad finishes.`}
              </p>
            </div>

            {exportError && (
              <div
                role="alert"
                className="rounded-xl bg-amber-500/10 border border-amber-500/25 px-4 py-2.5 text-xs text-amber-200"
              >
                {exportError}
              </div>
            )}

            <button
              type="button"
              onClick={onConfirmWatchAd}
              className="min-h-[50px] w-full px-4 py-3 text-sm font-semibold rounded-xl bg-white text-[#08080A] hover:bg-zinc-200 active:scale-[0.99] flex items-center justify-center gap-2 transition"
            >
              <PlayCircle className="w-4 h-4" />
              <span>
                {totalRequiredAds > 1
                  ? `Watch Ad ${nextAdStep} of ${totalRequiredAds} & Download`
                  : 'Watch Ad & Download'}
              </span>
            </button>
          </div>
        )}

        {/* State 1: Rewarded Ad running */}
        {isRunningAd && (
          <div className="rounded-xl bg-[#08080A] border border-white/10 p-5 flex items-center gap-3">
            <Loader2 className="w-5 h-5 text-white animate-spin shrink-0" />
            <div>
              <p className="text-sm font-semibold text-white">
                {totalRequiredAds > 1
                  ? `Opening ${adProviderLabel} ad (${currentAdStep} of ${totalRequiredAds})...`
                  : `Opening ${adProviderLabel} ad...`}
              </p>
              <p className="text-xs text-zinc-400 mt-0.5">
                {totalRequiredAds > 1 && currentAdStep < totalRequiredAds
                  ? 'One more quick ad will play right after this to start your HD video.'
                  : 'Your HD video will prepare automatically as soon as the ad completes.'}
              </p>
            </div>
          </div>
        )}

        {/* State 2: Encoding HD MP4 */}
        {isExporting && !isRunningAd && (
          <div className="rounded-xl bg-[#08080A] border border-white/10 p-5 space-y-3.5">
            <div className="flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <Loader2 className="w-4 h-4 text-white animate-spin" />
                <span className="text-sm font-medium text-white">Preparing HD MP4...</span>
              </div>
              <span className="text-sm font-mono font-semibold text-white tabular-nums">
                {exportProgress}%
              </span>
            </div>

            <div className="h-2 w-full rounded-full bg-white/10 overflow-hidden">
              <div
                className="h-full bg-white transition-all duration-150"
                style={{ width: `${exportProgress}%` }}
              />
            </div>

            <div className="flex items-center justify-between text-xs text-zinc-400">
              <span>Rendered privately on your phone.</span>
              <button
                type="button"
                onClick={onCancelExport}
                className="text-zinc-300 hover:text-white font-medium"
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {/* State 3: Error (when not on the ad confirmation screen) */}
        {exportError && !awaitingAdConfirm && !isExporting && !isRunningAd && (
          <div className="space-y-3">
            <div
              role="alert"
              className="rounded-xl bg-red-500/10 border border-red-500/25 px-4 py-3 text-sm text-red-200"
            >
              {exportError}
            </div>
            <button
              type="button"
              onClick={onRetry}
              className="min-h-[48px] w-full px-4 py-2.5 text-sm font-semibold rounded-xl bg-white text-[#08080A] hover:bg-zinc-200 transition"
            >
              Try Again
            </button>
          </div>
        )}

        {/* State 4: Ready to Save / Send */}
        {exportedVideo && !isExporting && !isRunningAd && (
          <div className="space-y-4">
            <div className="flex items-center gap-3.5 rounded-xl bg-[#08080A] border border-white/10 p-3">
              <video
                src={exportedVideo.url}
                controls
                playsInline
                muted
                loop
                className="w-16 aspect-[9/16] rounded-lg bg-black object-cover shrink-0 border border-white/10"
              />
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-1.5 text-emerald-400 text-sm font-semibold">
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span className="text-white">Video Ready</span>
                </div>
                <p className="text-xs font-mono text-zinc-400 tabular-nums">
                  {exportedVideo.width}×{exportedVideo.height} · .{exportedVideo.extension.toUpperCase()} ·{' '}
                  {(exportedVideo.blob.size / (1024 * 1024)).toFixed(2)} MB
                </p>
                <p className="text-xs text-zinc-400">
                  {isTelegram
                    ? 'Send to your Telegram chat to save to Gallery or share to WhatsApp Status.'
                    : 'Your download started. Save again or share directly below.'}
                </p>
              </div>
            </div>

            <div className="space-y-2.5">
              {/* Primary: Send directly to Telegram Chat */}
              <button
                type="button"
                onClick={onSendToTelegramChat}
                disabled={isSendingTelegram}
                className="min-h-[48px] w-full px-4 py-2.5 text-sm font-semibold rounded-xl bg-white text-[#08080A] hover:bg-zinc-200 disabled:opacity-50 flex items-center justify-center gap-2 transition whitespace-nowrap"
              >
                {isSendingTelegram ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
                <span>{isSendingTelegram ? 'Sending to Telegram...' : 'Send to My Telegram Chat'}</span>
              </button>

              {telegramSendStatus && (
                <p
                  className={`text-xs px-3 py-2 rounded-lg border ${
                    telegramSendStatus.ok
                      ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                      : 'bg-amber-500/10 border-amber-500/25 text-amber-200'
                  }`}
                >
                  {telegramSendStatus.message}
                </p>
              )}

              {/* Secondary: Save / Download + Web Share */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={onDirectDownload}
                  disabled={isSendingTelegram || isPreparingDownload}
                  className={`min-h-[46px] w-full px-4 py-2 text-xs font-semibold rounded-xl bg-white/[0.08] border border-white/15 text-white hover:bg-white/[0.14] active:scale-[0.99] disabled:opacity-50 flex items-center justify-center gap-1.5 transition whitespace-nowrap ${
                    nativeShareSupported ? '' : 'sm:col-span-2'
                  }`}
                >
                  {isPreparingDownload ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <Download className="w-4 h-4" />
                  )}
                  <span>{isPreparingDownload ? 'Preparing Download...' : 'Download Video'}</span>
                </button>

                {nativeShareSupported && (
                  <button
                    type="button"
                    onClick={onNativeShare}
                    className="min-h-[46px] w-full px-4 py-2 text-xs font-semibold rounded-xl bg-white/[0.06] border border-white/10 text-zinc-200 hover:text-white hover:bg-white/[0.12] flex items-center justify-center gap-1.5 transition whitespace-nowrap"
                  >
                    <Share2 className="w-4 h-4" />
                    <span>Share to Apps</span>
                  </button>
                )}
              </div>

              {downloadNotice && (
                <p className="text-xs px-3 py-2 rounded-lg border bg-white/[0.04] border-white/10 text-zinc-300">
                  {downloadNotice}
                </p>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
