import { jsonResponse } from '../_lib/security';
import {
  clampRequiredAds,
  ensureTapLinksTables,
  recordTapLinkEvent,
  resolveVisitorKey,
  TapLinkRow,
  validateDestinationUrl,
} from '../_lib/taplinks';
import { PagesHandler } from '../_lib/types';

export const onRequestPost: PagesHandler = async ({ request, env }) => {
  await ensureTapLinksTables(env.DB);

  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return jsonResponse({ error: 'Invalid JSON request body.' }, 400);
  }

  const code = typeof body.code === 'string' ? body.code.trim().toLowerCase() : '';
  if (!/^[a-z0-9_-]{3,32}$/.test(code)) {
    return jsonResponse({ error: 'Invalid link code.' }, 400);
  }

  const row = await env.DB.prepare(
    `SELECT id, code, destination_url, title, clicks, unlocks, required_ads
     FROM taplinks
     WHERE code = ?`
  )
    .bind(code)
    .first<TapLinkRow>();

  if (!row) {
    return jsonResponse({ error: 'TapLink not found.' }, 404);
  }

  // Re-validate stored URL before returning to client
  const checked = validateDestinationUrl(row.destination_url);
  if (!checked.ok) {
    return jsonResponse({ error: 'Destination URL is no longer valid.' }, 400);
  }

  const requiredAds = clampRequiredAds(row.required_ads, 1, 6, 1);
  const adsCompletedRaw = Number(body.ads_completed);
  const adsCompleted = Number.isFinite(adsCompletedRaw) ? Math.floor(adsCompletedRaw) : 1;
  if (requiredAds > 1 && adsCompleted < requiredAds) {
    return jsonResponse(
      { error: `Please watch all ${requiredAds} short ads to unlock this link.` },
      400
    );
  }

  const initData = typeof body.initData === 'string' ? body.initData : '';
  const visitorId = typeof body.visitor_id === 'string' ? body.visitor_id : '';
  const visitorKey = await resolveVisitorKey(env, request, initData, visitorId);

  const eventWrites: Array<Promise<unknown>> = [
    env.DB.prepare('UPDATE taplinks SET unlocks = unlocks + ? WHERE code = ?')
      .bind(requiredAds, code)
      .run(),
  ];
  for (let i = 0; i < requiredAds; i += 1) {
    eventWrites.push(recordTapLinkEvent(env.DB, row.code, 'unlock', visitorKey));
  }
  await Promise.all(eventWrites);

  return jsonResponse({
    ok: true,
    code: row.code,
    title: row.title,
    destination_url: checked.url,
    required_ads: requiredAds,
    unlocks: (Number(row.unlocks) || 0) + requiredAds,
  });
};
