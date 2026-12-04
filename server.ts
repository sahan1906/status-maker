import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express, { Request, Response, NextFunction } from 'express';
import dotenv from 'dotenv';

dotenv.config();

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// In-memory local preview mirror of Cloudflare D1 tables (users & app_settings).
// In production on Cloudflare Pages, /functions/api/* connects directly to Cloudflare D1 (env.DB).
interface LocalUser {
  telegram_id: string;
  username: string;
  videos_created: number;
  created_at: string;
  last_active_at: string;
}

interface LocalTapLink {
  id: string;
  code: string;
  destination_url: string;
  title: string;
  creator_type: 'app' | 'api';
  creator_ref: string;
  creator_label: string;
  clicks: number;
  unlocks: number;
  required_ads: number;
  created_at: number;
}

interface LocalTapLinkKey {
  id: string;
  name: string;
  contact_note: string;
  key_prefix: string;
  key_hash: string;
  status: 'active' | 'revoked';
  daily_limit: number;
  links_created: number;
  last_used_at: number | null;
  created_at: number;
}

interface LocalTapLinkPayout {
  id: string;
  creator_ref: string;
  creator_name: string;
  method: 'upi' | 'usdt_ton' | 'telegram_stars';
  destination: string;
  amount_usd: number;
  views_snapshot: number;
  cpm_snapshot: number;
  status: 'pending' | 'paid' | 'rejected';
  admin_note: string;
  created_at: number;
  updated_at: number;
}

interface LocalTapLinkEvent {
  code: string;
  event_type: 'visit' | 'unlock';
  visitor_key: string;
  created_at: number;
}

const usersMap = new Map<string, LocalUser>();
const tapLinksMap = new Map<string, LocalTapLink>();
const tapLinkKeysMap = new Map<string, LocalTapLinkKey>();
const tapLinkPayoutsMap = new Map<string, LocalTapLinkPayout>();
const tapLinkEvents: LocalTapLinkEvent[] = [];
const settingsMap = new Map<string, string>([
  ['site_name', 'ReelCraft'],
  ['watermark_text', 'ReelCraft'],
  ['watermark_enabled', 'true'],
  ['reward_ad_enabled', 'false'],
  ['ad_provider', 'adsgram'],
  ['adsgram_block_id', ''],
  ['adsgram_block_id_2', ''],
  ['download_ad_count', '2'],
  ['second_api_ad_count', '2'],
  ['monetag_zone_id', ''],
  ['richads_pub_id', ''],
  ['gigapub_id', ''],
  ['cleanads_rewarded_enabled', 'false'],
  ['cleanads_rewarded_placement_id', ''],
  ['cleanads_interstitial_enabled', 'false'],
  ['cleanads_interstitial_placement_id', ''],
  ['cleanads_test_mode', 'false'],
  ['shorts_ad_enabled', 'true'],
  ['shorts_ad_every_n', '1'],
  ['shorts_download_ad_enabled', 'false'],
  ['shorts_channel_id', ''],
  ['telegram_bot_username', ''],
  ['telegram_miniapp_short_name', ''],
  ['taplinks_cpm_usd', '1.5'],
]);

const RUNTIME_SESSION_SECRET =
  (process.env.SESSION_SECRET || '').trim() ||
  crypto.randomBytes(32).toString('hex');

const PUBLIC_KEYS = [
  'site_name',
  'watermark_text',
  'watermark_enabled',
  'reward_ad_enabled',
  'ad_provider',
  'adsgram_block_id',
  'adsgram_block_id_2',
  'download_ad_count',
  'second_api_ad_count',
  'monetag_zone_id',
  'richads_pub_id',
  'gigapub_id',
  'cleanads_rewarded_enabled',
  'cleanads_rewarded_placement_id',
  'cleanads_interstitial_enabled',
  'cleanads_interstitial_placement_id',
  'cleanads_test_mode',
  'shorts_ad_enabled',
  'shorts_ad_every_n',
  'shorts_download_ad_enabled',
  'telegram_bot_username',
  'telegram_miniapp_short_name',
  'taplinks_cpm_usd',
] as const;

const BOOLEAN_KEYS = new Set<string>([
  'watermark_enabled',
  'reward_ad_enabled',
  'cleanads_rewarded_enabled',
  'cleanads_interstitial_enabled',
  'cleanads_test_mode',
  'shorts_ad_enabled',
  'shorts_download_ad_enabled',
]);

function extractCleanAdsPlacementId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const plMatch = trimmed.match(/\b(pl_[a-zA-Z0-9_-]+)\b/);
  if (plMatch?.[1]) return plMatch[1].slice(0, 120);
  const propMatch = trimmed.match(/placementId\s*[:=]\s*['"`]([^'"`\s]+)['"`]/i);
  if (propMatch?.[1]) return propMatch[1].trim().slice(0, 120);
  return trimmed.slice(0, 120);
}

const ALLOWED_PROVIDERS = new Set(['adsgram', 'monetag', 'richads', 'gigapub']);

function timingSafeEqualStr(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

function hashPasswordNode(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPasswordNode(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const derived = crypto.scryptSync(password, parts[1], 32).toString('hex');
  return timingSafeEqualStr(derived, parts[2]);
}

function issueToken(): string {
  const exp = Date.now() + 1000 * 60 * 60 * 12;
  const nonce = crypto.randomBytes(8).toString('hex');
  const payload = `admin.${exp}.${nonce}`;
  const sig = crypto
    .createHmac('sha256', RUNTIME_SESSION_SECRET)
    .update(payload)
    .digest('hex');
  return `${payload}.${sig}`;
}

function verifyToken(authHeader?: string): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 4 || parts[0] !== 'admin') return false;
  const exp = Number(parts[1]);
  if (!Number.isFinite(exp) || exp < Date.now()) return false;
  const payload = `${parts[0]}.${parts[1]}.${parts[2]}`;
  const expected = crypto
    .createHmac('sha256', RUNTIME_SESSION_SECRET)
    .update(payload)
    .digest('hex');
  return timingSafeEqualStr(parts[3], expected);
}

function requireAdmin(req: Request, res: Response, next: NextFunction): void {
  if (!verifyToken(req.headers.authorization)) {
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }
  next();
}

function getEffectiveBotToken(): string {
  const dbVal = (settingsMap.get('bot_token') || '').trim();
  return dbVal || (process.env.TELEGRAM_BOT_TOKEN || '').trim();
}

function maskSecret(val: string): string {
  if (!val) return '';
  if (val.length <= 10) return '••••••••';
  return `${val.slice(0, 6)}••••••${val.slice(-4)}`;
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // Public non-secret config
  app.get('/api/config', (_req, res) => {
    const out: Record<string, string | boolean | number> = {};
    for (const key of PUBLIC_KEYS) {
      const val = settingsMap.get(key) ?? '';
      if (BOOLEAN_KEYS.has(key)) {
        out[key] = val === 'true';
      } else if (key === 'shorts_ad_every_n') {
        const parsed = Number.parseInt(val || '1', 10);
        out[key] = Number.isFinite(parsed) ? Math.max(1, Math.min(10, parsed)) : 1;
      } else if (key === 'download_ad_count') {
        out[key] = val === '1' ? 1 : 2;
      } else if (key === 'second_api_ad_count') {
        const parsed = Number.parseInt(val || '2', 10);
        out[key] = Number.isFinite(parsed) ? Math.max(2, Math.min(6, parsed)) : 2;
      } else {
        out[key] = val;
      }
    }
    res.setHeader('Cache-Control', 'no-store');
    res.json(out);
  });

  // Admin auth status + bootstrap + login
  app.get('/api/admin/auth', (_req, res) => {
    const envPassword = (process.env.ADMIN_PASSWORD || '').trim();
    if (envPassword) {
      res.json({ needsSetup: false, envControlled: true });
      return;
    }
    const storedHash = settingsMap.get('admin_password_hash');
    res.json({ needsSetup: !storedHash, envControlled: false });
  });

  app.post('/api/admin/auth', (req, res) => {
    const action = req.body?.action === 'bootstrap' ? 'bootstrap' : 'login';
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const envPassword = (process.env.ADMIN_PASSWORD || '').trim();

    if (action === 'bootstrap') {
      if (envPassword) {
        res.status(403).json({ error: 'Admin password is managed by ADMIN_PASSWORD secret.' });
        return;
      }
      if (settingsMap.get('admin_password_hash')) {
        res.status(403).json({ error: 'Admin setup is already complete.' });
        return;
      }
      if (password.trim().length < 8) {
        res.status(400).json({ error: 'Choose an admin password of at least 8 characters.' });
        return;
      }
      settingsMap.set('admin_password_hash', hashPasswordNode(password));
      res.json({ ok: true, token: issueToken() });
      return;
    }

    if (!password) {
      res.status(400).json({ error: 'Password is required.' });
      return;
    }

    let valid = false;
    if (envPassword) {
      valid = timingSafeEqualStr(password, envPassword);
    } else {
      const storedHash = settingsMap.get('admin_password_hash');
      if (!storedHash) {
        res.status(403).json({ error: 'Admin password has not been set up yet.' });
        return;
      }
      valid = verifyPasswordNode(password, storedHash);
    }

    if (!valid) {
      res.status(401).json({ error: 'Invalid admin password.' });
      return;
    }

    res.json({ ok: true, token: issueToken() });
  });

  // Protected Admin Stats
  app.get('/api/admin/stats', requireAdmin, (_req, res) => {
    const now = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    let totalVideos = 0;
    let activeToday = 0;
    for (const u of usersMap.values()) {
      totalVideos += u.videos_created;
      if (now - Date.parse(u.last_active_at) <= dayMs) {
        activeToday += 1;
      }
    }
    res.json({
      totalUsers: usersMap.size,
      totalVideos,
      activeToday,
    });
  });

  // Protected Admin Settings
  app.get('/api/admin/settings', requireAdmin, (_req, res) => {
    const token = getEffectiveBotToken();
    res.json({
      site_name: settingsMap.get('site_name') || 'ReelCraft',
      watermark_text: settingsMap.get('watermark_text') || 'ReelCraft',
      watermark_enabled: settingsMap.get('watermark_enabled') === 'true',
      reward_ad_enabled: settingsMap.get('reward_ad_enabled') === 'true',
      ad_provider: settingsMap.get('ad_provider') || 'adsgram',
      adsgram_block_id: settingsMap.get('adsgram_block_id') || '',
      adsgram_block_id_2: settingsMap.get('adsgram_block_id_2') || '',
      download_ad_count: settingsMap.get('download_ad_count') === '1' ? 1 : 2,
      second_api_ad_count: Math.max(
        2,
        Math.min(6, Number.parseInt(settingsMap.get('second_api_ad_count') || '2', 10) || 2)
      ),
      monetag_zone_id: settingsMap.get('monetag_zone_id') || '',
      richads_pub_id: settingsMap.get('richads_pub_id') || '',
      gigapub_id: settingsMap.get('gigapub_id') || '',
      cleanads_rewarded_enabled: settingsMap.get('cleanads_rewarded_enabled') === 'true',
      cleanads_rewarded_placement_id: settingsMap.get('cleanads_rewarded_placement_id') || '',
      cleanads_interstitial_enabled: settingsMap.get('cleanads_interstitial_enabled') === 'true',
      cleanads_interstitial_placement_id: settingsMap.get('cleanads_interstitial_placement_id') || '',
      cleanads_test_mode: settingsMap.get('cleanads_test_mode') === 'true',
      shorts_ad_enabled: (settingsMap.get('shorts_ad_enabled') ?? 'true') === 'true',
      shorts_ad_every_n: Math.max(
        1,
        Math.min(10, Number.parseInt(settingsMap.get('shorts_ad_every_n') || '1', 10) || 1)
      ),
      shorts_download_ad_enabled: (settingsMap.get('shorts_download_ad_enabled') ?? 'false') === 'true',
      shorts_channel_id: settingsMap.get('shorts_channel_id') || '',
      telegram_bot_username: settingsMap.get('telegram_bot_username') || '',
      telegram_miniapp_short_name: settingsMap.get('telegram_miniapp_short_name') || '',
      bot_token_configured: Boolean(token),
      bot_token_masked: maskSecret(token),
    });
  });

  app.post('/api/admin/settings', requireAdmin, (req, res) => {
    const body = (req.body || {}) as Record<string, unknown>;
    const keys = [...PUBLIC_KEYS, 'shorts_channel_id', 'bot_token'] as const;
    for (const key of keys) {
      if (!(key in body)) continue;
      const raw = body[key];
      if (key === 'bot_token') {
        if (typeof raw === 'string' && raw.trim()) {
          settingsMap.set('bot_token', raw.trim().slice(0, 120));
        }
        continue;
      }
      if (BOOLEAN_KEYS.has(key)) {
        settingsMap.set(key, raw === true || raw === 'true' ? 'true' : 'false');
        continue;
      }
      if (key === 'shorts_ad_every_n') {
        const n = Number.parseInt(String(raw ?? '1'), 10);
        settingsMap.set(key, String(Number.isFinite(n) ? Math.max(1, Math.min(10, n)) : 1));
        continue;
      }
      if (key === 'download_ad_count') {
        settingsMap.set(key, String(raw) === '1' || Number(raw) === 1 ? '1' : '2');
        continue;
      }
      if (key === 'second_api_ad_count') {
        const n = Number.parseInt(String(raw ?? '2'), 10);
        settingsMap.set(key, String(Number.isFinite(n) ? Math.max(2, Math.min(6, n)) : 2));
        continue;
      }
      if (key === 'ad_provider') {
        settingsMap.set(
          key,
          typeof raw === 'string' && ALLOWED_PROVIDERS.has(raw) ? raw : 'adsgram'
        );
        continue;
      }
      if (
        (key === 'cleanads_rewarded_placement_id' || key === 'cleanads_interstitial_placement_id') &&
        typeof raw === 'string'
      ) {
        settingsMap.set(key, extractCleanAdsPlacementId(raw));
        continue;
      }
      if (typeof raw === 'string') {
        settingsMap.set(key, raw.trim().slice(0, 120));
      }
    }
    res.json({ ok: true });
  });

  // Protected Admin Webhook registration
  app.post('/api/admin/webhook', requireAdmin, async (req, res) => {
    const botToken = getEffectiveBotToken();
    if (!botToken) {
      res.status(400).json({ error: 'Save a Telegram Bot Token first.' });
      return;
    }
    const rawBase = (process.env.APP_URL || `https://${req.headers.host || ''}`).trim();
    let parsedOrigin = '';
    try {
      const parsed = new URL(rawBase);
      if (parsed.protocol === 'https:') {
        parsedOrigin = parsed.origin;
      }
    } catch {
      parsedOrigin = '';
    }
    if (!parsedOrigin) {
      res.status(400).json({ error: 'Webhook requires a valid HTTPS domain (Cloudflare Pages URL).' });
      return;
    }
    const webhookUrl = `${parsedOrigin}/api/telegram/webhook`;
    const payload: Record<string, string> = { url: webhookUrl };
    if (process.env.TELEGRAM_WEBHOOK_SECRET?.trim()) {
      payload.secret_token = process.env.TELEGRAM_WEBHOOK_SECRET.trim();
    }
    try {
      const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const tgData = (await tgRes.json().catch(() => ({}))) as { ok?: boolean; description?: string };
      if (!tgRes.ok || !tgData.ok) {
        res.status(502).json({ error: tgData.description || 'Telegram rejected webhook setup.' });
        return;
      }
      res.json({ ok: true, webhookUrl, description: tgData.description || 'Webhook registered.' });
    } catch {
      res.status(502).json({ error: 'Could not reach Telegram Bot API.' });
    }
  });

  // Protected Batched Broadcast (25 per batch)
  app.post('/api/admin/broadcast', requireAdmin, async (req, res) => {
    const botToken = getEffectiveBotToken();
    if (!botToken) {
      res.status(400).json({ error: 'Configure your Telegram Bot Token before broadcasting.' });
      return;
    }
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 1000) : '';
    const offset =
      typeof req.body?.offset === 'number' && Number.isFinite(req.body.offset) && req.body.offset >= 0
        ? Math.floor(req.body.offset)
        : 0;
    if (!message) {
      res.status(400).json({ error: 'Broadcast message cannot be empty.' });
      return;
    }
    const allUsers = Array.from(usersMap.values());
    const batch = allUsers.slice(offset, offset + 25);
    let sent = 0;
    let failed = 0;
    await Promise.all(
      batch.map(async (u) => {
        try {
          const tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: u.telegram_id, text: message }),
          });
          const data = (await tgRes.json().catch(() => ({}))) as { ok?: boolean };
          if (tgRes.ok && data.ok) sent += 1;
          else failed += 1;
        } catch {
          failed += 1;
        }
      })
    );
    const nextOffset = offset + batch.length;
    const done = batch.length < 25 || nextOffset >= allUsers.length;
    res.json({ ok: true, sent, failed, processed: batch.length, total: allUsers.length, nextOffset, done });
  });

  // Preview endpoint for send-video when running outside Cloudflare Pages
  app.post('/api/send-video', (_req, res) => {
    const botToken = getEffectiveBotToken();
    if (!botToken) {
      res.status(503).json({
        error: 'Telegram Bot Token is not configured yet. Use Save / Share below, or configure your bot in /admin.',
      });
      return;
    }
    res.status(401).json({
      error: 'Open ReelCraft inside Telegram to send videos directly to your Telegram chat.',
    });
  });

  // Self-hosted Shorts feed (starts empty until videos are posted to your private Telegram channel)
  app.get('/api/shorts', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      videos: [],
      total: 0,
      has_more: false,
      offset: 0,
      limit: 12,
    });
  });

  app.post('/api/shorts-like', (req, res) => {
    const videoId = typeof req.body?.video_id === 'string' ? req.body.video_id.trim() : '';
    if (!videoId) {
      res.status(400).json({ error: 'Invalid short ID.' });
      return;
    }
    res.json({ ok: true, video_id: videoId, likes: 0 });
  });

  app.get('/api/admin/shorts', requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      shorts_channel_id: settingsMap.get('shorts_channel_id') || '',
      videos: [],
    });
  });

  app.delete('/api/admin/shorts', requireAdmin, (req, res) => {
    res.json({ ok: true, id: String(req.query.id || '') });
  });

  // ---- TapLinks Local Preview Mirror (matches Cloudflare D1 /functions/api/*) ----
  const RESERVED_TL_ALIASES = new Set(['admin', 'api', 'edits', 'shorts', 'taplinks', 'templates', 'editor', 'l', 'v1']);
  const TL_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

  const genTlCode = (len = 7) => {
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i += 1) out += TL_ALPHABET[bytes[i] % TL_ALPHABET.length];
    return out;
  };

  const sha256Node = (val: string) => crypto.createHash('sha256').update(val).digest('hex');

  const validateTlUrl = (raw: unknown, origin: string): { ok: true; url: string; host: string } | { ok: false; error: string } => {
    if (typeof raw !== 'string' || !raw.trim()) return { ok: false, error: 'Destination URL is required.' };
    let candidate = raw.trim();
    if (candidate.length > 2048) return { ok: false, error: 'Destination URL is too long.' };
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) candidate = `https://${candidate}`;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return { ok: false, error: 'Enter a valid http:// or https:// destination URL.' };
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { ok: false, error: 'Only http:// and https:// URLs are allowed.' };
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host === '[::1]' ||
      /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
      !host.includes('.')
    ) {
      return { ok: false, error: 'Enter a valid public destination domain.' };
    }
    try {
      if (parsed.origin === new URL(origin).origin && parsed.pathname.startsWith('/l/')) {
        return { ok: false, error: 'Cannot shorten an existing TapLink URL.' };
      }
    } catch {
      // ignore
    }
    return { ok: true, url: parsed.toString(), host: parsed.hostname.replace(/^www\./, '') };
  };

  const buildTlUrls = (code: string, origin: string) => {
    const bot = (settingsMap.get('telegram_bot_username') || '').replace(/^@+/, '').trim();
    const appName = (settingsMap.get('telegram_miniapp_short_name') || '').trim();
    const webUrl = `${origin.replace(/\/+$/, '')}/l/${encodeURIComponent(code)}`;
    const telegramUrl = bot
      ? appName
        ? `https://t.me/${bot}/${appName}?startapp=${encodeURIComponent(`tl_${code}`)}`
        : `https://t.me/${bot}?startapp=${encodeURIComponent(`tl_${code}`)}`
      : '';
    return { short_url: telegramUrl || webUrl, telegram_url: telegramUrl, web_url: webUrl };
  };

  const getReqOrigin = (req: Request) => {
    const proto = (req.headers['x-forwarded-proto'] as string) || req.protocol || 'https';
    const host = req.headers.host || `localhost:${PORT}`;
    return `${proto}://${host}`;
  };

  const verifyDevKeyLocal = (req: Request): { ok: true; key: LocalTapLinkKey } | { ok: false; status: number; error: string } => {
    const auth = req.headers.authorization || '';
    const xKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '';
    const rawKey = auth.startsWith('Bearer ') ? auth.slice(7).trim() : xKey.trim();
    if (!rawKey || !rawKey.startsWith('tl_live_') || rawKey.length < 24) {
      return { ok: false, status: 401, error: 'Missing or invalid TapLinks API key.' };
    }
    const hash = sha256Node(rawKey);
    const found = Array.from(tapLinkKeysMap.values()).find((k) => timingSafeEqualStr(k.key_hash, hash));
    if (!found) return { ok: false, status: 401, error: 'Invalid API key.' };
    if (found.status !== 'active') return { ok: false, status: 403, error: 'This API key is suspended.' };
    const dayStart = Date.now() - 24 * 60 * 60 * 1000;
    const used24h = Array.from(tapLinksMap.values()).filter(
      (l) => l.creator_type === 'api' && l.creator_ref === found.id && l.created_at >= dayStart
    ).length;
    if (found.daily_limit > 0 && used24h >= found.daily_limit) {
      return { ok: false, status: 429, error: `Daily quota reached (${found.daily_limit}/24h).` };
    }
    return { ok: true, key: found };
  };

  app.get('/api/taplinks', (req, res) => {
    const origin = getReqOrigin(req);
    const code = String(req.query.code || '').trim().toLowerCase();
    const codesParam = String(req.query.codes || '').trim();

    if (code) {
      const row = tapLinksMap.get(code);
      if (!row) {
        res.status(404).json({ error: 'TapLink not found or expired.' });
        return;
      }
      row.clicks += 1;
      const rawVis = String(req.query.visitor_id || req.headers['x-visitor-id'] || '').trim();
      const visKey = rawVis
        ? `web_${sha256Node(rawVis).slice(0, 16)}`
        : `fp_${sha256Node(`${req.ip || 'local'}|${req.headers['user-agent'] || ''}`).slice(0, 16)}`;
      tapLinkEvents.push({ code: row.code, event_type: 'visit', visitor_key: visKey, created_at: Date.now() });
      res.json({
        ok: true,
        link: {
          code: row.code,
          title: row.title,
          destination_host: new URL(row.destination_url).hostname.replace(/^www\./, ''),
          clicks: row.clicks,
          unlocks: row.unlocks,
          required_ads: row.required_ads,
          created_at: new Date(row.created_at).toISOString(),
          ...buildTlUrls(row.code, origin),
        },
      });
      return;
    }

    const creatorRefParam = String(req.query.creator_ref || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const byCode = new Map<string, LocalTapLink>();

    if (creatorRefParam) {
      for (const row of tapLinksMap.values()) {
        if (row.creator_type === 'app' && row.creator_ref === creatorRefParam) {
          byCode.set(row.code, row);
        }
      }
    }

    if (codesParam) {
      const codes = codesParam
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 40);
      for (const c of codes) {
        const found = tapLinksMap.get(c);
        if (found && !byCode.has(found.code)) byCode.set(found.code, found);
      }
    }

    const links = Array.from(byCode.values())
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 60)
      .map((row) => ({
        id: row.id,
        code: row.code,
        title: row.title,
        destination_url: row.destination_url,
        destination_host: new URL(row.destination_url).hostname.replace(/^www\./, ''),
        clicks: row.clicks,
        unlocks: row.unlocks,
        required_ads: row.required_ads,
        created_at: new Date(row.created_at).toISOString(),
        ...buildTlUrls(row.code, origin),
      }));

    const cpm = Math.max(0.1, Math.min(50, Number.parseFloat(settingsMap.get('taplinks_cpm_usd') || '1.5') || 1.5));
    res.json({ ok: true, cpm_usd: Number(cpm.toFixed(2)), links });
  });

  app.post('/api/taplinks', (req, res) => {
    const origin = getReqOrigin(req);
    const checked = validateTlUrl(req.body?.url, origin);
    if (!checked.ok) {
      res.status(400).json({ error: checked.error });
      return;
    }
    const rawAlias = typeof req.body?.alias === 'string' ? req.body.alias.trim().toLowerCase() : '';
    if (rawAlias) {
      if (!/^[a-z0-9_-]{3,32}$/.test(rawAlias) || RESERVED_TL_ALIASES.has(rawAlias)) {
        res.status(400).json({ error: 'Invalid or reserved custom alias.' });
        return;
      }
      if (tapLinksMap.has(rawAlias)) {
        res.status(409).json({ error: `Alias "${rawAlias}" is already taken.` });
        return;
      }
    }
    const code = rawAlias || genTlCode(7);
    const title =
      typeof req.body?.title === 'string' && req.body.title.trim()
        ? req.body.title.replace(/\s+/g, ' ').trim().slice(0, 90)
        : checked.host;
    const creatorRef = typeof req.body?.creator_ref === 'string' ? req.body.creator_ref.trim().slice(0, 64) : '';
    const requiredAds: 1 | 2 = Number(req.body?.required_ads) === 2 ? 2 : 1;
    const row: LocalTapLink = {
      id: `tl_${Date.now().toString(36)}_${genTlCode(5)}`,
      code,
      destination_url: checked.url,
      title,
      creator_type: 'app',
      creator_ref: creatorRef,
      creator_label: creatorRef ? `User ${creatorRef}` : 'Mini App',
      clicks: 0,
      unlocks: 0,
      required_ads: requiredAds,
      created_at: Date.now(),
    };
    tapLinksMap.set(code, row);
    res.status(201).json({
      ok: true,
      link: {
        id: row.id,
        code: row.code,
        title: row.title,
        destination_url: row.destination_url,
        destination_host: checked.host,
        clicks: 0,
        unlocks: 0,
        required_ads: requiredAds,
        created_at: new Date(row.created_at).toISOString(),
        ...buildTlUrls(row.code, origin),
      },
    });
  });

  app.post('/api/taplinks-unlock', (req, res) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim().toLowerCase() : '';
    const row = tapLinksMap.get(code);
    if (!row) {
      res.status(404).json({ error: 'TapLink not found.' });
      return;
    }
    const requiredAds = Math.max(1, Math.min(6, row.required_ads || 1));
    const adsCompleted = Number.isFinite(Number(req.body?.ads_completed)) ? Math.floor(Number(req.body?.ads_completed)) : 1;
    if (requiredAds > 1 && adsCompleted < requiredAds) {
      res.status(400).json({ error: `Please watch all ${requiredAds} short ads to unlock this link.` });
      return;
    }
    row.unlocks += requiredAds;
    const rawVis = String(req.body?.visitor_id || req.headers['x-visitor-id'] || '').trim();
    const visKey = rawVis
      ? `web_${sha256Node(rawVis).slice(0, 16)}`
      : `fp_${sha256Node(`${req.ip || 'local'}|${req.headers['user-agent'] || ''}`).slice(0, 16)}`;
    for (let i = 0; i < requiredAds; i += 1) {
      tapLinkEvents.push({ code: row.code, event_type: 'unlock', visitor_key: visKey, created_at: Date.now() });
    }
    res.json({
      ok: true,
      code: row.code,
      title: row.title,
      destination_url: row.destination_url,
      required_ads: requiredAds,
      unlocks: row.unlocks,
    });
  });

  const getLocalCpm = () => {
    const parsed = Number.parseFloat(settingsMap.get('taplinks_cpm_usd') || '1.5');
    if (!Number.isFinite(parsed)) return 1.5;
    return Number(Math.max(0.1, Math.min(50, parsed)).toFixed(2));
  };

  const buildLocalCreatorPayoutSummary = (creatorRef: string) => {
    const cpm = getLocalCpm();
    const myLinks = creatorRef
      ? Array.from(tapLinksMap.values()).filter(
          (l) => l.creator_type === 'app' && l.creator_ref === creatorRef
        )
      : [];
    const totalViews = myLinks.reduce((s, l) => s + l.clicks, 0);
    const verifiedAdViews = myLinks.reduce((s, l) => s + l.unlocks, 0);
    const totalEarned = Math.floor(((verifiedAdViews / 1000) * cpm) * 10000) / 10000;
    const payouts = creatorRef
      ? Array.from(tapLinkPayoutsMap.values())
          .filter((p) => p.creator_ref === creatorRef)
          .sort((a, b) => b.created_at - a.created_at)
      : [];
    const paidUsd = payouts.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount_usd, 0);
    const pendingUsd = payouts
      .filter((p) => p.status === 'pending')
      .reduce((s, p) => s + p.amount_usd, 0);
    const availableUsd = Math.max(0, Math.floor((totalEarned - paidUsd - pendingUsd) * 100) / 100);
    return {
      cpm_usd: cpm,
      min_payout_usd: 5,
      payout_day: 10,
      stats: {
        total_links: myLinks.length,
        total_views: totalViews,
        verified_ad_views: verifiedAdViews,
        total_earned_usd: Number(totalEarned.toFixed(2)),
        paid_usd: Number(paidUsd.toFixed(2)),
        pending_usd: Number(pendingUsd.toFixed(2)),
        available_usd: Number(availableUsd.toFixed(2)),
        has_pending: payouts.some((p) => p.status === 'pending'),
      },
      payouts: payouts.map((p) => ({
        id: p.id,
        method: p.method,
        destination: p.destination,
        amount_usd: Number(p.amount_usd.toFixed(2)),
        views_snapshot: p.views_snapshot,
        status: p.status,
        admin_note: p.admin_note,
        created_at: new Date(p.created_at).toISOString(),
        updated_at: new Date(p.updated_at).toISOString(),
      })),
    };
  };

  app.get('/api/taplinks-payouts', (req, res) => {
    const creatorRef = String(req.query.creator_ref || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    res.json({ ok: true, ...buildLocalCreatorPayoutSummary(creatorRef) });
  });

  app.post('/api/taplinks-payouts', (req, res) => {
    const method = req.body?.method;
    if (method !== 'upi' && method !== 'usdt_ton' && method !== 'telegram_stars') {
      res.status(400).json({ error: 'Choose a valid payout method: UPI, USDT (TON), or Telegram Stars.' });
      return;
    }
    const rawDest = typeof req.body?.destination === 'string' ? req.body.destination.trim() : '';
    if (!rawDest) {
      res.status(400).json({ error: 'Enter your payout destination.' });
      return;
    }
    if (method === 'upi' && !/^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9.-]{2,32}$/.test(rawDest)) {
      res.status(400).json({ error: 'Enter a valid UPI ID (e.g. name@okaxis).' });
      return;
    }
    if (method === 'usdt_ton' && !/^[A-Za-z0-9_-]{32,96}$/.test(rawDest)) {
      res.status(400).json({ error: 'Enter a valid TON wallet address for USDT.' });
      return;
    }
    const cleanDest = method === 'telegram_stars' ? (rawDest.startsWith('@') ? rawDest : `@${rawDest}`) : rawDest;
    if (method === 'telegram_stars' && !/^@[a-zA-Z0-9_]{3,36}$/.test(cleanDest)) {
      res.status(400).json({ error: 'Enter a valid Telegram @username for Telegram Stars.' });
      return;
    }

    const creatorRef = String(req.body?.creator_ref || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    const creatorName = typeof req.body?.creator_name === 'string' ? req.body.creator_name.trim().slice(0, 64) : 'Creator';
    if (!creatorRef) {
      res.status(400).json({ error: 'Create a TapLink first to track your balance.' });
      return;
    }
    const summary = buildLocalCreatorPayoutSummary(creatorRef);
    if (summary.stats.has_pending) {
      res.status(409).json({ error: 'You already have a pending payout request scheduled for the 10th.' });
      return;
    }
    if (summary.stats.available_usd < 5) {
      res.status(400).json({
        error: `Minimum payout is $5.00. Your current available balance is $${summary.stats.available_usd.toFixed(2)}.`,
      });
      return;
    }
    const requested = req.body?.amount_usd ? Math.floor(Number(req.body.amount_usd) * 100) / 100 : summary.stats.available_usd;
    if (!Number.isFinite(requested) || requested < 5 || requested > summary.stats.available_usd) {
      res.status(400).json({ error: `Enter an amount between $5.00 and $${summary.stats.available_usd.toFixed(2)}.` });
      return;
    }
    const id = `pay_${Date.now().toString(36)}_${genTlCode(5)}`;
    const now = Date.now();
    tapLinkPayoutsMap.set(id, {
      id,
      creator_ref: creatorRef,
      creator_name: creatorName,
      method,
      destination: cleanDest,
      amount_usd: requested,
      views_snapshot: summary.stats.verified_ad_views,
      cpm_snapshot: summary.cpm_usd,
      status: 'pending',
      admin_note: '',
      created_at: now,
      updated_at: now,
    });
    res.status(201).json({
      ok: true,
      message: `Payout request for $${requested.toFixed(2)} submitted! Payouts are processed on the 10th of every month.`,
      ...buildLocalCreatorPayoutSummary(creatorRef),
    });
  });

  // Verified Developer API v1
  app.options('/api/v1/taplinks*', (_req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-API-Key');
    res.status(204).end();
  });

  app.get('/api/v1/taplinks', (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const auth = verifyDevKeyLocal(req);
    if (!auth.ok) {
      res.status(auth.status).json({ ok: false, error: auth.error });
      return;
    }
    const origin = getReqOrigin(req);
    const own = Array.from(tapLinksMap.values())
      .filter((l) => l.creator_type === 'api' && l.creator_ref === auth.key.id)
      .sort((a, b) => b.created_at - a.created_at)
      .slice(0, 50)
      .map((row) => ({
        code: row.code,
        title: row.title,
        destination_url: row.destination_url,
        destination_host: new URL(row.destination_url).hostname.replace(/^www\./, ''),
        clicks: row.clicks,
        unlocks: row.unlocks,
        required_ads: row.required_ads,
        created_at: new Date(row.created_at).toISOString(),
        ...buildTlUrls(row.code, origin),
      }));
    res.json({ ok: true, partner: auth.key.name, daily_limit: auth.key.daily_limit, total: own.length, links: own });
  });

  const getLocalSecondApiAdCount = () => {
    const n = Number.parseInt(settingsMap.get('second_api_ad_count') || '2', 10);
    return Number.isFinite(n) ? Math.max(2, Math.min(6, n)) : 2;
  };

  const handleV1ShortenLocal = (mode: '1x' | '2x') => (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const auth = verifyDevKeyLocal(req);
    if (!auth.ok) {
      res.status(auth.status).json({ ok: false, error: auth.error });
      return;
    }
    const requiredAds = mode === '2x' ? getLocalSecondApiAdCount() : 1;
    const origin = getReqOrigin(req);
    const checked = validateTlUrl(req.body?.url, origin);
    if (!checked.ok) {
      res.status(400).json({ ok: false, error: checked.error });
      return;
    }
    const rawAlias = typeof req.body?.alias === 'string' ? req.body.alias.trim().toLowerCase() : '';
    if (rawAlias && (!/^[a-z0-9_-]{3,32}$/.test(rawAlias) || RESERVED_TL_ALIASES.has(rawAlias) || tapLinksMap.has(rawAlias))) {
      res.status(409).json({ ok: false, error: 'Alias invalid or already taken.' });
      return;
    }
    const code = rawAlias || genTlCode(7);
    const row: LocalTapLink = {
      id: `tl_${Date.now().toString(36)}_${genTlCode(5)}`,
      code,
      destination_url: checked.url,
      title: typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim().slice(0, 90) : checked.host,
      creator_type: 'api',
      creator_ref: auth.key.id,
      creator_label: `API · ${auth.key.name}`,
      clicks: 0,
      unlocks: 0,
      required_ads: requiredAds,
      created_at: Date.now(),
    };
    tapLinksMap.set(code, row);
    auth.key.links_created += 1;
    auth.key.last_used_at = Date.now();
    res.status(201).json({
      ok: true,
      code: row.code,
      title: row.title,
      destination_url: row.destination_url,
      required_ads: requiredAds,
      ...buildTlUrls(row.code, origin),
      created_at: new Date(row.created_at).toISOString(),
    });
  };

  const handleV1BulkLocal = (mode: '1x' | '2x') => (req: Request, res: Response) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    const auth = verifyDevKeyLocal(req);
    if (!auth.ok) {
      res.status(auth.status).json({ ok: false, error: auth.error });
      return;
    }
    const requiredAds = mode === '2x' ? getLocalSecondApiAdCount() : 1;
    const rawItems = Array.isArray(req.body?.links) ? req.body.links : Array.isArray(req.body?.urls) ? req.body.urls : null;
    if (!rawItems || rawItems.length === 0 || rawItems.length > 50) {
      res.status(400).json({ ok: false, error: 'Provide 1 to 50 items in "links".' });
      return;
    }
    const origin = getReqOrigin(req);
    const results: Array<Record<string, unknown>> = [];
    let created = 0;
    rawItems.forEach((entry: unknown, i: number) => {
      const rawUrl = typeof entry === 'string' ? entry : (entry as Record<string, unknown>)?.url;
      const rawTitle = typeof entry === 'object' && entry ? (entry as Record<string, unknown>).title : '';
      const checked = validateTlUrl(rawUrl, origin);
      if (!checked.ok) {
        results.push({ index: i, ok: false, url: rawUrl, error: checked.error });
        return;
      }
      const code = genTlCode(7);
      const row: LocalTapLink = {
        id: `tl_${Date.now().toString(36)}_${genTlCode(5)}`,
        code,
        destination_url: checked.url,
        title: typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle.trim().slice(0, 90) : checked.host,
        creator_type: 'api',
        creator_ref: auth.key.id,
        creator_label: `API · ${auth.key.name}`,
        clicks: 0,
        unlocks: 0,
        required_ads: requiredAds,
        created_at: Date.now(),
      };
      tapLinksMap.set(code, row);
      created += 1;
      results.push({
        index: i,
        ok: true,
        code,
        title: row.title,
        destination_url: row.destination_url,
        required_ads: requiredAds,
        ...buildTlUrls(code, origin),
      });
    });
    if (created > 0) {
      auth.key.links_created += created;
      auth.key.last_used_at = Date.now();
    }
    res.status(created > 0 ? 201 : 400).json({
      ok: true,
      required_ads: requiredAds,
      total_requested: rawItems.length,
      created,
      failed: rawItems.length - created,
      results,
    });
  };

  app.post('/api/v1/taplinks/shorten', handleV1ShortenLocal('1x'));
  app.post('/api/v1/taplinks/bulk', handleV1BulkLocal('1x'));
  app.post('/api/v1/taplinks/shorten-2x', handleV1ShortenLocal('2x'));
  app.post('/api/v1/taplinks/bulk-2x', handleV1BulkLocal('2x'));

  // Protected Admin TapLinks, Developer API Keys & Payouts
  app.get('/api/admin/taplinks', requireAdmin, (req, res) => {
    const origin = getReqOrigin(req);
    const links = Array.from(tapLinksMap.values()).sort((a, b) => b.created_at - a.created_at);
    const keys = Array.from(tapLinkKeysMap.values()).sort((a, b) => b.created_at - a.created_at);
    const payouts = Array.from(tapLinkPayoutsMap.values()).sort((a, b) => {
      if (a.status === 'pending' && b.status !== 'pending') return -1;
      if (a.status !== 'pending' && b.status === 'pending') return 1;
      return b.created_at - a.created_at;
    });
    const pendingPayouts = payouts.filter((p) => p.status === 'pending');
    const since24h = Date.now() - 24 * 60 * 60 * 1000;
    const visitVisitorsAll = new Set<string>();
    const unlockVisitorsAll = new Set<string>();
    const visitVisitorsToday = new Set<string>();
    const unlockVisitorsToday = new Set<string>();
    let visitsToday = 0;
    let adsWatchedToday = 0;
    for (const ev of tapLinkEvents) {
      if (ev.event_type === 'visit') {
        visitVisitorsAll.add(ev.visitor_key);
        if (ev.created_at >= since24h) {
          visitsToday += 1;
          visitVisitorsToday.add(ev.visitor_key);
        }
      } else {
        unlockVisitorsAll.add(ev.visitor_key);
        if (ev.created_at >= since24h) {
          adsWatchedToday += 1;
          unlockVisitorsToday.add(ev.visitor_key);
        }
      }
    }

    res.json({
      ok: true,
      cpm_usd: getLocalCpm(),
      stats: {
        totalLinks: links.length,
        totalClicks: links.reduce((sum, l) => sum + l.clicks, 0),
        totalUnlocks: links.reduce((sum, l) => sum + l.unlocks, 0),
        activeKeys: keys.filter((k) => k.status === 'active').length,
        pendingPayoutsCount: pendingPayouts.length,
        pendingPayoutsUsd: Number(pendingPayouts.reduce((s, p) => s + p.amount_usd, 0).toFixed(2)),
        uniqueVisitorsTotal: visitVisitorsAll.size,
        uniqueAdWatchersTotal: unlockVisitorsAll.size,
        visitsToday,
        adsWatchedToday,
        uniqueVisitorsToday: visitVisitorsToday.size,
        uniqueAdWatchersToday: unlockVisitorsToday.size,
      },
      apiKeys: keys.map((k) => ({
        id: k.id,
        name: k.name,
        contact_note: k.contact_note,
        key_prefix: k.key_prefix,
        status: k.status,
        daily_limit: k.daily_limit,
        links_created: k.links_created,
        last_used_at: k.last_used_at ? new Date(k.last_used_at).toISOString() : null,
        created_at: new Date(k.created_at).toISOString(),
      })),
      recentLinks: links.slice(0, 60).map((row) => ({
        id: row.id,
        code: row.code,
        title: row.title,
        destination_url: row.destination_url,
        destination_host: new URL(row.destination_url).hostname.replace(/^www\./, ''),
        creator_type: row.creator_type,
        creator_label: row.creator_label,
        clicks: row.clicks,
        unlocks: row.unlocks,
        required_ads: row.required_ads,
        created_at: new Date(row.created_at).toISOString(),
        ...buildTlUrls(row.code, origin),
      })),
      payouts: payouts.map((p) => ({
        id: p.id,
        creator_ref: p.creator_ref,
        creator_name: p.creator_name,
        method: p.method,
        destination: p.destination,
        amount_usd: Number(p.amount_usd.toFixed(2)),
        views_snapshot: p.views_snapshot,
        cpm_snapshot: p.cpm_snapshot,
        status: p.status,
        admin_note: p.admin_note,
        created_at: new Date(p.created_at).toISOString(),
        updated_at: new Date(p.updated_at).toISOString(),
      })),
    });
  });

  app.post('/api/admin/taplinks', requireAdmin, (req, res) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.replace(/\s+/g, ' ').trim().slice(0, 80) : '';
    if (!name) {
      res.status(400).json({ error: 'Enter the verified developer or partner name.' });
      return;
    }
    const contactNote = typeof req.body?.contact_note === 'string' ? req.body.contact_note.trim().slice(0, 140) : '';
    const parsedLimit = Number.parseInt(String(req.body?.daily_limit ?? '500'), 10);
    const dailyLimit = Number.isFinite(parsedLimit) ? Math.max(10, Math.min(50000, parsedLimit)) : 500;
    const plainKey = `tl_live_${crypto.randomBytes(24).toString('hex')}`;
    const keyPrefix = `${plainKey.slice(0, 14)}••••${plainKey.slice(-4)}`;
    const id = `key_${Date.now().toString(36)}_${genTlCode(5)}`;
    const entry: LocalTapLinkKey = {
      id,
      name,
      contact_note: contactNote,
      key_prefix: keyPrefix,
      key_hash: sha256Node(plainKey),
      status: 'active',
      daily_limit: dailyLimit,
      links_created: 0,
      last_used_at: null,
      created_at: Date.now(),
    };
    tapLinkKeysMap.set(id, entry);
    res.status(201).json({
      ok: true,
      plain_key: plainKey,
      apiKey: {
        id: entry.id,
        name: entry.name,
        contact_note: entry.contact_note,
        key_prefix: entry.key_prefix,
        status: entry.status,
        daily_limit: entry.daily_limit,
        links_created: 0,
        last_used_at: null,
        created_at: new Date(entry.created_at).toISOString(),
      },
    });
  });

  app.patch('/api/admin/taplinks', requireAdmin, (req, res) => {
    if (req.body?.type === 'cpm') {
      const parsed = Number.parseFloat(String(req.body?.cpm_usd ?? '1.5'));
      const clamped = Number.isFinite(parsed) ? Number(Math.max(0.1, Math.min(50, parsed)).toFixed(2)) : 1.5;
      settingsMap.set('taplinks_cpm_usd', String(clamped));
      res.json({ ok: true, cpm_usd: clamped });
      return;
    }

    if (req.body?.type === 'payout') {
      const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
      const status =
        req.body?.status === 'paid' || req.body?.status === 'rejected' || req.body?.status === 'pending'
          ? req.body.status
          : '';
      const found = tapLinkPayoutsMap.get(id);
      if (!found || !status) {
        res.status(400).json({ error: 'Invalid payout id or status.' });
        return;
      }
      found.status = status;
      found.admin_note = typeof req.body?.admin_note === 'string' ? req.body.admin_note.trim().slice(0, 160) : '';
      found.updated_at = Date.now();
      res.json({ ok: true, id, status, admin_note: found.admin_note, updated_at: new Date(found.updated_at).toISOString() });
      return;
    }

    const id = typeof req.body?.id === 'string' ? req.body.id.trim() : '';
    const status = req.body?.status === 'revoked' ? 'revoked' : req.body?.status === 'active' ? 'active' : '';
    const found = tapLinkKeysMap.get(id);
    if (!found || !status) {
      res.status(400).json({ error: 'Invalid key id or status.' });
      return;
    }
    found.status = status;
    res.json({ ok: true, id, status });
  });

  app.delete('/api/admin/taplinks', requireAdmin, (req, res) => {
    const rawType = req.query.type;
    const type = rawType === 'link' ? 'link' : rawType === 'payout' ? 'payout' : 'key';
    const id = String(req.query.id || '').trim();
    if (type === 'link') {
      for (const [code, row] of tapLinksMap.entries()) {
        if (row.id === id) tapLinksMap.delete(code);
      }
    } else if (type === 'payout') {
      tapLinkPayoutsMap.delete(id);
    } else {
      tapLinkKeysMap.delete(id);
    }
    res.json({ ok: true, type, id });
  });

  // Vite dev middleware or static dist serving
  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output missing');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`ReelCraft server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
