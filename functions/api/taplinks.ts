import { jsonResponse } from '../_lib/security';
import {
  buildTapLinkUrls,
  clampRequiredAds,
  createTapLinkRecord,
  ensureTapLinksTables,
  extractDestinationHost,
  getTapLinkBaseConfig,
  recordTapLinkEvent,
  resolveCreatorIdentity,
  resolveVisitorKey,
  sanitizeAlias,
  sanitizeTitle,
  TapLinkRow,
  validateDestinationUrl,
} from '../_lib/taplinks';
import { PagesHandler } from '../_lib/types';

export const onRequestGet: PagesHandler = async ({ request, env }) => {
  await ensureTapLinksTables(env.DB);
  const url = new URL(request.url);
  const code = (url.searchParams.get('code') || '').trim().toLowerCase();
  const codesParam = (url.searchParams.get('codes') || '').trim();
  const creatorRefParam = (url.searchParams.get('creator_ref') || '').trim();
  const initDataHeader = (request.headers.get('X-Telegram-Init-Data') || '').trim();
  const baseCfg = await getTapLinkBaseConfig(env.DB);

  // 1. Lookup single short link metadata for the audience ad-unlock screen
  if (code) {
    if (!/^[a-z0-9_-]{3,32}$/.test(code)) {
      return jsonResponse({ error: 'Invalid link code.' }, 400);
    }

    const row = await env.DB.prepare(
      `SELECT id, code, destination_url, title, clicks, unlocks, required_ads, created_at
       FROM taplinks
       WHERE code = ?`
    )
      .bind(code)
      .first<TapLinkRow>();

    if (!row) {
      return jsonResponse({ error: 'TapLink not found or expired.' }, 404);
    }

    // Record page visit click + unique visitor event
    const visitorIdParam = (url.searchParams.get('visitor_id') || '').trim();
    const visitorKey = await resolveVisitorKey(env, request, initDataHeader, visitorIdParam);
    await Promise.all([
      env.DB.prepare('UPDATE taplinks SET clicks = clicks + 1 WHERE code = ?').bind(code).run(),
      recordTapLinkEvent(env.DB, row.code, 'visit', visitorKey),
    ]);

    const urls = buildTapLinkUrls(row.code, url.origin, baseCfg.botUsername, baseCfg.miniAppShortName);

    return jsonResponse({
      ok: true,
      link: {
        code: row.code,
        title: row.title || extractDestinationHost(row.destination_url) || 'Shared Link',
        destination_host: extractDestinationHost(row.destination_url),
        clicks: (Number(row.clicks) || 0) + 1,
        unlocks: Number(row.unlocks) || 0,
        required_ads: clampRequiredAds(row.required_ads, 1, 6, 1),
        created_at: new Date(Number(row.created_at) || Date.now()).toISOString(),
        ...urls,
      },
    });
  }

  // 2. Refresh creator's own links (synced by verified Telegram ID / creator_ref + local codes)
  const identity = await resolveCreatorIdentity(env, initDataHeader, creatorRefParam);
  const rowsByCode = new Map<string, TapLinkRow>();

  if (identity.creatorRef) {
    const legacyRef = identity.creatorRef.startsWith('tg_')
      ? identity.creatorRef.slice(3)
      : identity.creatorRef;
    const { results } = await env.DB.prepare(
      `SELECT id, code, destination_url, title, clicks, unlocks, required_ads, created_at
       FROM taplinks
       WHERE creator_type = 'app' AND (creator_ref = ? OR creator_ref = ?)
       ORDER BY created_at DESC
       LIMIT 60`
    )
      .bind(identity.creatorRef, legacyRef)
      .all<TapLinkRow>();
    for (const row of results || []) {
      rowsByCode.set(row.code, row);
    }
  }

  if (codesParam) {
    const cleanCodes = Array.from(
      new Set(
        codesParam
          .split(',')
          .map((c) => c.trim().toLowerCase())
          .filter((c) => /^[a-z0-9_-]{3,32}$/.test(c))
      )
    ).slice(0, 40);

    if (cleanCodes.length > 0) {
      const placeholders = cleanCodes.map(() => '?').join(', ');
      const { results } = await env.DB.prepare(
        `SELECT id, code, destination_url, title, clicks, unlocks, required_ads, created_at
         FROM taplinks
         WHERE code IN (${placeholders})
         ORDER BY created_at DESC`
      )
        .bind(...cleanCodes)
        .all<TapLinkRow>();

      for (const row of results || []) {
        if (!rowsByCode.has(row.code)) {
          rowsByCode.set(row.code, row);
        }
      }
    }
  }

  const links = Array.from(rowsByCode.values())
    .sort((a, b) => (Number(b.created_at) || 0) - (Number(a.created_at) || 0))
    .slice(0, 60)
    .map((row) => ({
      id: row.id,
      code: row.code,
      title: row.title || extractDestinationHost(row.destination_url),
      destination_url: row.destination_url,
      destination_host: extractDestinationHost(row.destination_url),
      clicks: Number(row.clicks) || 0,
      unlocks: Number(row.unlocks) || 0,
      required_ads: clampRequiredAds(row.required_ads, 1, 6, 1),
      created_at: new Date(Number(row.created_at) || Date.now()).toISOString(),
      ...buildTapLinkUrls(row.code, url.origin, baseCfg.botUsername, baseCfg.miniAppShortName),
    }));

  return jsonResponse({ ok: true, cpm_usd: baseCfg.cpmUsd, links });
};

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const origin = new URL(request.url).origin;
  const validatedUrl = validateDestinationUrl(body.url, origin);
  if (!validatedUrl.ok) {
    return jsonResponse({ error: validatedUrl.error }, 400);
  }

  const validatedAlias = sanitizeAlias(body.alias);
  if (!validatedAlias.ok) {
    return jsonResponse({ error: validatedAlias.error }, 400);
  }

  const title = sanitizeTitle(body.title) || validatedUrl.host;
  const initData = typeof body.initData === 'string' ? body.initData : '';
  const fallbackRef = typeof body.creator_ref === 'string' ? body.creator_ref : '';
  const fallbackName = typeof body.creator_name === 'string' ? body.creator_name : '';

  const identity = await resolveCreatorIdentity(env, initData, fallbackRef, fallbackName);

  const requiredAds: 1 | 2 = Number(body.required_ads) === 2 ? 2 : 1;

  const created = await createTapLinkRecord({
    db: env.DB,
    destinationUrl: validatedUrl.url,
    title,
    alias: validatedAlias.alias,
    creatorType: 'app',
    creatorRef: identity.creatorRef,
    creatorLabel: identity.creatorName || 'Mini App',
    requiredAds,
  });

  if (!created.ok) {
    return jsonResponse({ error: created.error }, created.status);
  }

  const baseCfg = await getTapLinkBaseConfig(env.DB);
  const urls = buildTapLinkUrls(
    created.row.code,
    origin,
    baseCfg.botUsername,
    baseCfg.miniAppShortName
  );

  return jsonResponse(
    {
      ok: true,
      link: {
        id: created.row.id,
        code: created.row.code,
        title: created.row.title,
        destination_url: created.row.destination_url,
        destination_host: validatedUrl.host,
        clicks: 0,
        unlocks: 0,
        required_ads: created.row.required_ads,
        created_at: new Date(created.row.created_at).toISOString(),
        ...urls,
      },
    },
    201
  );
};
