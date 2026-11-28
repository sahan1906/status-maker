import { jsonResponse } from '../_lib/security';
import {
  computeEarningsUsd,
  ensureTapLinksTables,
  generateShortCode,
  getTapLinkBaseConfig,
  MIN_PAYOUT_USD,
  PAYOUT_DAY_OF_MONTH,
  resolveCreatorIdentity,
  TapLinkPayoutRow,
  validatePayoutDestination,
  validatePayoutMethod,
} from '../_lib/taplinks';
import { D1Database, PagesHandler } from '../_lib/types';

async function loadCreatorSummary(
  db: D1Database,
  creatorRef: string,
  cpmUsd: number
) {
  if (!creatorRef) {
    return {
      total_links: 0,
      total_views: 0,
      verified_ad_views: 0,
      total_earned_usd: 0,
      paid_usd: 0,
      pending_usd: 0,
      available_usd: 0,
      has_pending: false,
      payouts: [] as Array<{
        id: string;
        method: string;
        destination: string;
        amount_usd: number;
        views_snapshot: number;
        status: string;
        admin_note: string;
        created_at: string;
        updated_at: string;
      }>,
    };
  }

  const legacyRef = creatorRef.startsWith('tg_') ? creatorRef.slice(3) : creatorRef;

  const [linkAgg, payoutAgg, payoutsRes] = await Promise.all([
    db
      .prepare(
        `SELECT COUNT(*) as total_links,
                COALESCE(SUM(clicks), 0) as total_views,
                COALESCE(SUM(unlocks), 0) as verified_ad_views
         FROM taplinks
         WHERE creator_type = 'app' AND (creator_ref = ? OR creator_ref = ?)`
      )
      .bind(creatorRef, legacyRef)
      .first<{ total_links: number; total_views: number; verified_ad_views: number }>(),
    db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_usd ELSE 0 END), 0) as paid_usd,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN amount_usd ELSE 0 END), 0) as pending_usd,
                COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) as pending_count
         FROM taplink_payouts
         WHERE creator_ref = ? OR creator_ref = ?`
      )
      .bind(creatorRef, legacyRef)
      .first<{ paid_usd: number; pending_usd: number; pending_count: number }>(),
    db
      .prepare(
        `SELECT id, creator_ref, creator_name, method, destination, amount_usd, views_snapshot, cpm_snapshot, status, admin_note, created_at, updated_at
         FROM taplink_payouts
         WHERE creator_ref = ? OR creator_ref = ?
         ORDER BY created_at DESC
         LIMIT 30`
      )
      .bind(creatorRef, legacyRef)
      .all<TapLinkPayoutRow>(),
  ]);

  const totalLinks = Number(linkAgg?.total_links) || 0;
  const totalViews = Number(linkAgg?.total_views) || 0;
  const verifiedAdViews = Number(linkAgg?.verified_ad_views) || 0;
  const totalEarnedUsd = computeEarningsUsd(verifiedAdViews, cpmUsd);

  const payoutRows = payoutsRes.results || [];
  const paidUsd = Number(payoutAgg?.paid_usd) || 0;
  const pendingUsd = Number(payoutAgg?.pending_usd) || 0;
  const hasPending = (Number(payoutAgg?.pending_count) || 0) > 0;

  const availableUsd = Math.max(
    0,
    Math.floor((totalEarnedUsd - paidUsd - pendingUsd) * 100) / 100
  );

  return {
    total_links: totalLinks,
    total_views: totalViews,
    verified_ad_views: verifiedAdViews,
    total_earned_usd: Number(totalEarnedUsd.toFixed(2)),
    paid_usd: Number(paidUsd.toFixed(2)),
    pending_usd: Number(pendingUsd.toFixed(2)),
    available_usd: Number(availableUsd.toFixed(2)),
    has_pending: hasPending,
    payouts: payoutRows.map((p) => ({
      id: p.id,
      method: p.method,
      destination: p.destination,
      amount_usd: Number(Number(p.amount_usd).toFixed(2)),
      views_snapshot: Number(p.views_snapshot) || 0,
      status: p.status,
      admin_note: p.admin_note || '',
      created_at: new Date(Number(p.created_at) || Date.now()).toISOString(),
      updated_at: new Date(Number(p.updated_at) || Date.now()).toISOString(),
    })),
  };
}

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  await ensureTapLinksTables(env.DB);
  const url = new URL(request.url);
  const initDataHeader = (request.headers.get('X-Telegram-Init-Data') || '').trim();
  const creatorRefParam = (url.searchParams.get('creator_ref') || '').trim();

  const [baseCfg, identity] = await Promise.all([
    getTapLinkBaseConfig(env.DB),
    resolveCreatorIdentity(env, initDataHeader, creatorRefParam),
  ]);

  const summary = await loadCreatorSummary(env.DB, identity.creatorRef, baseCfg.cpmUsd);

  return jsonResponse({
    ok: true,
    cpm_usd: baseCfg.cpmUsd,
    min_payout_usd: MIN_PAYOUT_USD,
    payout_day: PAYOUT_DAY_OF_MONTH,
    creator_name: identity.creatorName,
    stats: {
      total_links: summary.total_links,
      total_views: summary.total_views,
      verified_ad_views: summary.verified_ad_views,
      total_earned_usd: summary.total_earned_usd,
      paid_usd: summary.paid_usd,
      pending_usd: summary.pending_usd,
      available_usd: summary.available_usd,
      has_pending: summary.has_pending,
    },
    payouts: summary.payouts,
  });
};

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  await ensureTapLinksTables(env.DB);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const method = validatePayoutMethod(body.method);
  if (!method) {
    return jsonResponse(
      { error: 'Choose a valid payout method: UPI, USDT (TON), or Telegram Stars.' },
      400
    );
  }

  const destCheck = validatePayoutDestination(method, body.destination);
  if (!destCheck.ok) {
    return jsonResponse({ error: destCheck.error }, 400);
  }

  const initData = typeof body.initData === 'string' ? body.initData : '';
  const fallbackRef = typeof body.creator_ref === 'string' ? body.creator_ref : '';
  const fallbackName = typeof body.creator_name === 'string' ? body.creator_name : '';

  const [baseCfg, identity] = await Promise.all([
    getTapLinkBaseConfig(env.DB),
    resolveCreatorIdentity(env, initData, fallbackRef, fallbackName),
  ]);

  if (!identity.creatorRef) {
    return jsonResponse(
      { error: 'Open TapLinks inside Telegram or create a link first to track your balance.' },
      400
    );
  }

  // Always compute available balance strictly on the server from real D1 ad views
  const summary = await loadCreatorSummary(env.DB, identity.creatorRef, baseCfg.cpmUsd);

  if (summary.has_pending) {
    return jsonResponse(
      {
        error:
          'You already have a pending payout request scheduled for the 10th of the month. Wait for it to finish before submitting another.',
      },
      409
    );
  }

  if (summary.available_usd < MIN_PAYOUT_USD) {
    return jsonResponse(
      {
        error: `Minimum payout is $${MIN_PAYOUT_USD.toFixed(2)}. Your current available balance is $${summary.available_usd.toFixed(2)}.`,
      },
      400
    );
  }

  const requestedRaw =
    body.amount_usd !== undefined && body.amount_usd !== null && body.amount_usd !== ''
      ? Number.parseFloat(String(body.amount_usd))
      : summary.available_usd;

  if (!Number.isFinite(requestedRaw)) {
    return jsonResponse({ error: 'Enter a valid payout amount in USD.' }, 400);
  }

  const requestedAmount = Math.floor(requestedRaw * 100) / 100;
  if (requestedAmount < MIN_PAYOUT_USD) {
    return jsonResponse(
      { error: `Minimum payout request is $${MIN_PAYOUT_USD.toFixed(2)}.` },
      400
    );
  }
  if (requestedAmount > summary.available_usd) {
    return jsonResponse(
      {
        error: `Requested amount exceeds your available balance ($${summary.available_usd.toFixed(2)}).`,
      },
      400
    );
  }

  const id = `pay_${Date.now().toString(36)}_${generateShortCode(6)}`;
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO taplink_payouts
      (id, creator_ref, creator_name, method, destination, amount_usd, views_snapshot, cpm_snapshot, status, admin_note, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', ?, ?)`
  )
    .bind(
      id,
      identity.creatorRef,
      identity.creatorName,
      method,
      destCheck.destination,
      requestedAmount,
      summary.verified_ad_views,
      baseCfg.cpmUsd,
      now,
      now
    )
    .run();

  const updated = await loadCreatorSummary(env.DB, identity.creatorRef, baseCfg.cpmUsd);

  return jsonResponse(
    {
      ok: true,
      message: `Payout request for $${requestedAmount.toFixed(2)} submitted! Payouts are processed on the ${PAYOUT_DAY_OF_MONTH}th of every month.`,
      cpm_usd: baseCfg.cpmUsd,
      min_payout_usd: MIN_PAYOUT_USD,
      payout_day: PAYOUT_DAY_OF_MONTH,
      stats: {
        total_links: updated.total_links,
        total_views: updated.total_views,
        verified_ad_views: updated.verified_ad_views,
        total_earned_usd: updated.total_earned_usd,
        paid_usd: updated.paid_usd,
        pending_usd: updated.pending_usd,
        available_usd: updated.available_usd,
        has_pending: updated.has_pending,
      },
      payouts: updated.payouts,
    },
    201
  );
};
