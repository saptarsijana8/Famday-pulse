import crypto from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Response } from 'express';
import { db } from '../src/db/index.ts';
import {
  circles,
  members,
  sarvamUsage,
  sarvamUserUsage,
  translationCache,
  ttsCache,
  users,
} from '../src/db/schema.ts';
import type { AuthRequest } from '../src/middleware/auth.ts';

const SARVAM_TTS_URL = 'https://api.sarvam.ai/text-to-speech';
const SARVAM_STT_URL = 'https://api.sarvam.ai/speech-to-text';
const SARVAM_TRANSLATE_URL = 'https://api.sarvam.ai/translate';
const SARVAM_CHAT_URL = 'https://api.sarvam.ai/v2/chat/completions';

const MAX_TEXT_LENGTH = 500;
const MAX_TRANSLATE_LENGTH = 2_000;
const MAX_MAYURA_LENGTH = 1_000;
const MAX_RECAP_CHUNK_CHARS = 460;
const MAX_RECAP_PULSES = 15;
const MAX_CACHE_ROWS = 200;
const MAX_TRANSLATION_CACHE_ROWS = 500;
const MAX_CACHE_AUDIO_BYTES = 2 * 1024 * 1024; // 2 MB cap per cached WAV
export const MAX_STT_AUDIO_BYTES = 1_048_576; // 1 MB cap per 30s voice note
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 20;
const UPSTREAM_TIMEOUT_MS = 15_000;
const STT_TIMEOUT_MS = 25_000;
const RECAP_TIMEOUT_MS = 90_000;
const SPEAKER_CACHE_TTL_MS = 12 * 60 * 60 * 1000;

export const ALLOWED_TTS_MODELS = new Set(['bulbul:v4-flash', 'bulbul:v3']);
export const ALLOWED_STT_MODES = new Set(['transcribe', 'codemix', 'translate', 'verbatim', 'translit']);
export const ALLOWED_TRANSLATE_MODES = new Set(['formal', 'modern-colloquial', 'classic-colloquial', 'code-mixed']);
export const ALLOWED_MOODS = new Set(['none', 'warm', 'funny', 'proud', 'whisper', 'soft']);

const LANG_DISPLAY_NAMES: Record<string, string> = {
  'en-IN': 'Indian English',
  'hi-IN': 'Hindi',
  'mr-IN': 'Marathi',
  'bn-IN': 'Bengali',
  'ta-IN': 'Tamil',
  'te-IN': 'Telugu',
  'gu-IN': 'Gujarati',
  'kn-IN': 'Kannada',
  'ml-IN': 'Malayalam',
  'pa-IN': 'Punjabi',
  'od-IN': 'Odia',
};

// Verified bulbul:v4-flash REST prosody ranges: pace 0.5..2.0, pitch -0.5..0.5,
// loudness 0.1..2.5, temperature 0.01..1.0.
const MOOD_PROSODY: Record<string, { pace: number; pitch: number; loudness: number; temperature: number }> = {
  warm: { pace: 0.96, pitch: 0.04, loudness: 1.0, temperature: 0.72 },
  funny: { pace: 1.08, pitch: 0.08, loudness: 1.08, temperature: 0.85 },
  proud: { pace: 0.94, pitch: -0.02, loudness: 1.12, temperature: 0.68 },
  whisper: { pace: 0.86, pitch: -0.06, loudness: 0.65, temperature: 0.6 },
  soft: { pace: 0.88, pitch: -0.04, loudness: 0.82, temperature: 0.62 },
};

function stripInlineTags(text: string): string {
  return text
    .replace(/<\/?(?:happy|sad|whisper|shout)>/gi, '')
    .replace(/\[(?:LAUGH|SIGH)\]/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export const ALLOWED_LANGUAGE_CODES = new Set([
  'en-IN',
  'hi-IN',
  'bn-IN',
  'gu-IN',
  'kn-IN',
  'ml-IN',
  'mr-IN',
  'od-IN',
  'pa-IN',
  'ta-IN',
  'te-IN',
]);

const DEFAULT_MODEL = 'bulbul:v4-flash';
const DEFAULT_LANGUAGE_CODE = 'en-IN';
export const FALLBACK_V4_SPEAKER = 'shubh_enhi_ads';
const SPEAKER_PATTERN = /^[a-z0-9_]{2,64}$/i;

// Odia uses tag "or" in bulbul:v4-flash persona IDs while its BCP-47 code is "od-IN".
const LANG_TO_SPEAKER_TAG: Record<string, string> = {
  'en-IN': 'en',
  'hi-IN': 'hi',
  'bn-IN': 'bn',
  'gu-IN': 'gu',
  'kn-IN': 'kn',
  'ml-IN': 'ml',
  'mr-IN': 'mr',
  'od-IN': 'or',
  'pa-IN': 'pa',
  'ta-IN': 'ta',
  'te-IN': 'te',
};

// Verified baseline defaults from docs.sarvam.ai. Languages without a confirmed
// dedicated speaker fall back to Sarvam's multilingual default (shubh_enhi_ads),
// and discoverV4Speakers() upgrades them from the live valid speaker list if available.
const BASE_SPEAKER_BY_LANG: Record<string, string> = {
  'en-IN': 'simran_en_customer',
  'hi-IN': 'kavya_hi_conversational',
  'bn-IN': FALLBACK_V4_SPEAKER,
  'gu-IN': FALLBACK_V4_SPEAKER,
  'kn-IN': FALLBACK_V4_SPEAKER,
  'ml-IN': FALLBACK_V4_SPEAKER,
  'mr-IN': FALLBACK_V4_SPEAKER,
  'od-IN': FALLBACK_V4_SPEAKER,
  'pa-IN': FALLBACK_V4_SPEAKER,
  'ta-IN': FALLBACK_V4_SPEAKER,
  'te-IN': FALLBACK_V4_SPEAKER,
};

const AUDIO_EXT_BY_MIME: Record<string, string> = {
  'audio/webm': 'webm',
  'audio/mp4': 'mp4',
  'audio/x-m4a': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/aac': 'aac',
};

// Cached live bulbul:v4-flash speaker catalog (populated lazily from HTTP 400 validation lists).
let cachedSpeakersByLang: Record<string, string> | null = null;
let cachedValidSpeakers: Set<string> | null = null;
let speakerCacheUpdatedAt = 0;

// Per-user + per-IP sliding window rate limiter (keeps burst traffic bounded).
const rateBuckets = new Map<string, number[]>();

function utcDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function parseCsvEnv(name: string, lowercase = false): Set<string> {
  const raw = process.env[name]?.trim() || '';
  if (!raw) return new Set();
  const items = raw
    .split(',')
    .map((s) => (lowercase ? s.trim().toLowerCase() : s.trim()))
    .filter(Boolean);
  return new Set(items);
}

export function getDailyLimit(): number {
  const parsed = Number(process.env['SARVAM_DAILY_LIMIT']);
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  return 200;
}

export function getUserDailyLimit(): number {
  const parsed = Number(process.env['SARVAM_USER_DAILY_LIMIT']);
  if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  return 20;
}

/**
 * Fail-closed allowlist check for all Sarvam routes.
 * Grants access only if the verified caller email is in SARVAM_ALLOWED_EMAILS
 * OR the caller owns / is a linked member of a circle in SARVAM_ALLOWED_CIRCLE_IDS.
 */
export async function isUserAllowedForSarvam(req: AuthRequest): Promise<boolean> {
  if (!req.user?.uid) return false;

  const allowedEmails = parseCsvEnv('SARVAM_ALLOWED_EMAILS', true);
  const allowedCircleIds = parseCsvEnv('SARVAM_ALLOWED_CIRCLE_IDS', false);

  if (allowedEmails.size === 0 && allowedCircleIds.size === 0) {
    return false;
  }

  const email = (req.user.email || '').trim().toLowerCase();
  if (allowedEmails.size > 0 && req.user.email_verified === true && email && allowedEmails.has(email)) {
    return true;
  }

  if (allowedCircleIds.size > 0) {
    try {
      const [me] = await db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.uid, req.user.uid))
        .limit(1);
      if (!me) return false;

      const circleIdList = [...allowedCircleIds];
      const [owned] = await db
        .select({ id: circles.id })
        .from(circles)
        .where(and(eq(circles.ownerUserId, me.id), inArray(circles.id, circleIdList)))
        .limit(1);
      if (owned) return true;

      const [membership] = await db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.userId, me.id), inArray(members.circleId, circleIdList)))
        .limit(1);
      if (membership) return true;
    } catch (error) {
      console.error('[sarvam-access] circle allowlist check failed:', error);
      return false;
    }
  }

  return false;
}

export async function requireSarvamAccess(req: AuthRequest, res: Response): Promise<boolean> {
  const allowed = await isUserAllowedForSarvam(req);
  if (!allowed) {
    res.status(403).json({
      error: 'Voice and translation features are enabled only for approved accounts or circles.',
    });
    return false;
  }
  return true;
}

export function checkRateLimit(req: AuthRequest, res: Response): boolean {
  const clientKey = req.user?.uid ? `u:${req.user.uid}` : `ip:${req.ip || 'unknown'}`;
  const now = Date.now();
  const recent = (rateBuckets.get(clientKey) ?? []).filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
    rateBuckets.set(clientKey, recent);
    res.setHeader('Retry-After', '60');
    res.status(429).json({ error: 'Too many voice requests. Please wait a minute and try again.' });
    return false;
  }
  recent.push(now);
  rateBuckets.set(clientKey, recent);
  if (rateBuckets.size > 1000) {
    for (const [key, timestamps] of rateBuckets.entries()) {
      const alive = timestamps.filter((ts) => now - ts < RATE_LIMIT_WINDOW_MS);
      if (alive.length === 0) rateBuckets.delete(key);
      else rateBuckets.set(key, alive);
    }
  }
  return true;
}

function normalizeMimeType(raw: string): string {
  return raw.split(';')[0]?.trim().toLowerCase() || '';
}

function buildCacheKey(model: string, languageCode: string, speaker: string, text: string, mood = 'none'): string {
  const moodPart = mood && mood !== 'none' ? `|mood:${mood}` : '';
  return crypto
    .createHash('sha256')
    .update(`${model}|${languageCode}|${speaker}${moodPart}|${text}`)
    .digest('hex');
}

function buildTranslationCacheKey(model: string, mode: string, sourceLang: string, targetLang: string, text: string): string {
  return crypto
    .createHash('sha256')
    .update(`${model}|${mode}|${sourceLang}|${targetLang}|${text}`)
    .digest('hex');
}

function extractValidSpeakersFromError(errorBody: string): string[] {
  const matches = errorBody.match(/\b[a-z][a-z0-9]*_[a-z]{2,6}_[a-z0-9_]+\b/gi) ?? [];
  const unique = new Set<string>();
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (
      lower.startsWith('language_') ||
      lower.startsWith('target_') ||
      lower.startsWith('source_') ||
      lower.startsWith('request_') ||
      lower.startsWith('api_') ||
      lower.startsWith('audio_') ||
      lower.startsWith('sample_')
    ) {
      continue;
    }
    unique.add(lower);
  }
  return [...unique];
}

function buildSpeakerMapFromCatalog(speakerIds: string[]): Record<string, string> {
  const styleRank = (id: string): number => {
    if (id.includes('conversational')) return 0;
    if (id.includes('companion')) return 1;
    if (id.includes('customer')) return 2;
    if (id.includes('narration')) return 3;
    if (id.includes('support')) return 4;
    if (id.includes('ads')) return 6;
    return 5;
  };

  const result: Record<string, string> = { ...BASE_SPEAKER_BY_LANG };
  const validSet = new Set(speakerIds.map((s) => s.toLowerCase()));
  const fallback = validSet.has(FALLBACK_V4_SPEAKER)
    ? FALLBACK_V4_SPEAKER
    : speakerIds[0] || FALLBACK_V4_SPEAKER;

  for (const langCode of ALLOWED_LANGUAGE_CODES) {
    const tag = LANG_TO_SPEAKER_TAG[langCode];
    const candidates = speakerIds
      .filter((id) => {
        const parts = id.split('_');
        return parts.length >= 3 && parts[1] === tag;
      })
      .sort((a, b) => styleRank(a) - styleRank(b));

    if (candidates.length > 0) {
      result[langCode] = candidates[0];
    } else if (validSet.has(BASE_SPEAKER_BY_LANG[langCode])) {
      result[langCode] = BASE_SPEAKER_BY_LANG[langCode];
    } else {
      result[langCode] = fallback;
    }
  }

  cachedValidSpeakers = validSet;
  cachedSpeakersByLang = result;
  speakerCacheUpdatedAt = Date.now();
  return result;
}

/**
 * Discovers valid bulbul:v4-flash speakers from Sarvam's HTTP 400 validation
 * response (zero audio synthesized, zero TTS quota used) and caches for 12h.
 */
async function discoverV4Speakers(): Promise<Record<string, string>> {
  if (cachedSpeakersByLang && Date.now() - speakerCacheUpdatedAt < SPEAKER_CACHE_TTL_MS) {
    return cachedSpeakersByLang;
  }

  const apiKey = process.env['SARVAM_API_KEY']?.trim();
  if (!apiKey) {
    return { ...BASE_SPEAKER_BY_LANG };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8_000);
  try {
    const probe = await fetch(SARVAM_TTS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-subscription-key': apiKey,
      },
      body: JSON.stringify({
        text: 'ok',
        model: DEFAULT_MODEL,
        language_code: DEFAULT_LANGUAGE_CODE,
        speaker: '__catalog_lookup__',
      }),
      signal: controller.signal,
    });

    if (probe.status === 400) {
      const bodyText = await probe.text();
      const found = extractValidSpeakersFromError(bodyText);
      if (found.length >= 5) {
        return buildSpeakerMapFromCatalog(found);
      }
    }
  } catch {
    // Best-effort discovery; fall back cleanly to BASE_SPEAKER_BY_LANG.
  } finally {
    clearTimeout(timeout);
  }

  return cachedSpeakersByLang ?? { ...BASE_SPEAKER_BY_LANG };
}

export async function resolveSpeakerForLanguage(languageCode: string): Promise<string> {
  const map = await discoverV4Speakers();
  return map[languageCode] || BASE_SPEAKER_BY_LANG[languageCode] || FALLBACK_V4_SPEAKER;
}

export async function handleVoicesRequest(req: AuthRequest, res: Response): Promise<void> {
  if (!checkRateLimit(req, res)) return;
  if (!(await requireSarvamAccess(req, res))) return;

  const speakersByLanguage = await discoverV4Speakers();
  res.json({
    model: DEFAULT_MODEL,
    fallbackSpeaker: FALLBACK_V4_SPEAKER,
    speakersByLanguage,
    dedicatedLanguages: [...ALLOWED_LANGUAGE_CODES].filter((code) => {
      const tag = LANG_TO_SPEAKER_TAG[code];
      const speaker = speakersByLanguage[code] || '';
      return speaker.split('_')[1] === tag;
    }),
  });
}

async function getCachedTts(cacheKey: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ audioBase64: ttsCache.audioBase64 })
      .from(ttsCache)
      .where(eq(ttsCache.cacheKey, cacheKey))
      .limit(1);
    if (!row) return null;
    void db
      .update(ttsCache)
      .set({ lastAccessedAt: new Date() })
      .where(eq(ttsCache.cacheKey, cacheKey))
      .catch(() => {});
    return row.audioBase64;
  } catch (error) {
    console.warn('[tts-cache] lookup failed:', error);
    return null;
  }
}

async function saveCachedTts(cacheKey: string, audioBase64: string): Promise<void> {
  const byteSize = Buffer.byteLength(audioBase64, 'base64');
  if (byteSize > MAX_CACHE_AUDIO_BYTES) return;
  try {
    await db
      .insert(ttsCache)
      .values({
        cacheKey,
        audioBase64,
        mimeType: 'audio/wav',
        byteSize,
        lastAccessedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: ttsCache.cacheKey,
        set: {
          audioBase64,
          byteSize,
          lastAccessedAt: new Date(),
        },
      });

    const oldest = await db
      .select({ cacheKey: ttsCache.cacheKey })
      .from(ttsCache)
      .orderBy(asc(ttsCache.lastAccessedAt))
      .offset(MAX_CACHE_ROWS)
      .limit(20);
    if (oldest.length > 0) {
      await db.delete(ttsCache).where(
        inArray(
          ttsCache.cacheKey,
          oldest.map((r) => r.cacheKey),
        ),
      );
    }
  } catch (error) {
    console.warn('[tts-cache] persist failed:', error);
  }
}

async function getCachedTranslation(cacheKey: string): Promise<string | null> {
  try {
    const [row] = await db
      .select({ translatedText: translationCache.translatedText })
      .from(translationCache)
      .where(eq(translationCache.cacheKey, cacheKey))
      .limit(1);
    return row?.translatedText ?? null;
  } catch (error) {
    console.warn('[translate-cache] lookup failed:', error);
    return null;
  }
}

async function saveCachedTranslation(cacheKey: string, translatedText: string): Promise<void> {
  try {
    await db
      .insert(translationCache)
      .values({ cacheKey, translatedText })
      .onConflictDoUpdate({
        target: translationCache.cacheKey,
        set: { translatedText },
      });

    const oldest = await db
      .select({ cacheKey: translationCache.cacheKey })
      .from(translationCache)
      .orderBy(asc(translationCache.createdAt))
      .offset(MAX_TRANSLATION_CACHE_ROWS)
      .limit(30);
    if (oldest.length > 0) {
      await db.delete(translationCache).where(
        inArray(
          translationCache.cacheKey,
          oldest.map((r) => r.cacheKey),
        ),
      );
    }
  } catch (error) {
    console.warn('[translate-cache] persist failed:', error);
  }
}

/**
 * Atomic persistent daily Sarvam quota check enforcing both:
 * 1. Global app limit (SARVAM_DAILY_LIMIT) in sarvam_usage
 * 2. Per-user daily limit (SARVAM_USER_DAILY_LIMIT) in sarvam_user_usage
 */
export async function reserveSarvamDailyQuota(
  endpointType: 'tts' | 'stt' | 'translate' | 'recap',
  userUid: string,
): Promise<{
  allowed: boolean;
  scope?: 'global' | 'user';
  used: number;
  limit: number;
}> {
  const today = utcDateKey();
  const globalLimit = getDailyLimit();
  const userLimit = getUserDailyLimit();

  try {
    const [globalRows, userRows] = await Promise.all([
      db
        .select({ callCount: sarvamUsage.callCount })
        .from(sarvamUsage)
        .where(eq(sarvamUsage.usageDate, today)),
      db
        .select({ callCount: sarvamUserUsage.callCount })
        .from(sarvamUserUsage)
        .where(and(eq(sarvamUserUsage.usageDate, today), eq(sarvamUserUsage.userUid, userUid))),
    ]);

    const globalTotal = globalRows.reduce((sum, r) => sum + r.callCount, 0);
    if (globalTotal >= globalLimit) {
      return { allowed: false, scope: 'global', used: globalTotal, limit: globalLimit };
    }

    const userTotal = userRows.reduce((sum, r) => sum + r.callCount, 0);
    if (userTotal >= userLimit) {
      return { allowed: false, scope: 'user', used: userTotal, limit: userLimit };
    }

    await Promise.all([
      db
        .insert(sarvamUsage)
        .values({ usageDate: today, endpointType, callCount: 1 })
        .onConflictDoUpdate({
          target: [sarvamUsage.usageDate, sarvamUsage.endpointType],
          set: { callCount: sql`${sarvamUsage.callCount} + 1` },
        }),
      db
        .insert(sarvamUserUsage)
        .values({ usageDate: today, userUid, endpointType, callCount: 1 })
        .onConflictDoUpdate({
          target: [
            sarvamUserUsage.usageDate,
            sarvamUserUsage.userUid,
            sarvamUserUsage.endpointType,
          ],
          set: { callCount: sql`${sarvamUserUsage.callCount} + 1` },
        }),
    ]);

    return { allowed: true, used: globalTotal + 1, limit: globalLimit };
  } catch (error) {
    console.error('[sarvam-usage] quota check failed:', error);
    throw new Error('Could not verify daily voice quota.', { cause: error });
  }
}

export async function refundSarvamDailyQuota(
  endpointType: 'tts' | 'stt' | 'translate' | 'recap',
  userUid: string,
): Promise<void> {
  const today = utcDateKey();
  try {
    await Promise.all([
      db
        .update(sarvamUsage)
        .set({ callCount: sql`GREATEST(0, ${sarvamUsage.callCount} - 1)` })
        .where(and(eq(sarvamUsage.usageDate, today), eq(sarvamUsage.endpointType, endpointType))),
      db
        .update(sarvamUserUsage)
        .set({ callCount: sql`GREATEST(0, ${sarvamUserUsage.callCount} - 1)` })
        .where(
          and(
            eq(sarvamUserUsage.usageDate, today),
            eq(sarvamUserUsage.userUid, userUid),
            eq(sarvamUserUsage.endpointType, endpointType),
          ),
        ),
    ]);
  } catch (error) {
    console.warn('[sarvam-usage] quota refund failed:', error);
  }
}

export async function getSarvamDailyStatus(): Promise<{
  configured: boolean;
  dailyLimit: number;
  dailyUsed: number;
  userDailyLimit: number;
  allowlistConfigured: boolean;
}> {
  const configured = Boolean(process.env['SARVAM_API_KEY']?.trim());
  const dailyLimit = getDailyLimit();
  const userDailyLimit = getUserDailyLimit();
  const allowlistConfigured =
    parseCsvEnv('SARVAM_ALLOWED_EMAILS', true).size > 0 ||
    parseCsvEnv('SARVAM_ALLOWED_CIRCLE_IDS', false).size > 0;
  try {
    const rows = await db
      .select({ callCount: sarvamUsage.callCount })
      .from(sarvamUsage)
      .where(eq(sarvamUsage.usageDate, utcDateKey()));
    return {
      configured,
      dailyLimit,
      dailyUsed: rows.reduce((sum, r) => sum + r.callCount, 0),
      userDailyLimit,
      allowlistConfigured,
    };
  } catch {
    return { configured, dailyLimit, dailyUsed: 0, userDailyLimit, allowlistConfigured };
  }
}

function validateTtsPayload(body: unknown):
  | {
      ok: true;
      value: { text: string; speaker: string | null; model: string; language_code: string; mood: string };
    }
  | { ok: false; error: string } {
  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const raw = body as Record<string, unknown>;
  const rawText = typeof raw['text'] === 'string' ? raw['text'].trim() : '';
  if (!rawText) {
    return { ok: false, error: 'text is required.' };
  }
  if (rawText.length > MAX_TEXT_LENGTH) {
    return { ok: false, error: `text must be ${MAX_TEXT_LENGTH} characters or fewer.` };
  }
  // bulbul:v4-flash reads literal inline tags aloud; strip them cleanly before synthesis.
  const text = stripInlineTags(rawText);
  if (!text) {
    return { ok: false, error: 'text is required.' };
  }

  const model =
    typeof raw['model'] === 'string' && raw['model'].trim() ? raw['model'].trim() : DEFAULT_MODEL;
  if (!ALLOWED_TTS_MODELS.has(model)) {
    return { ok: false, error: 'Unsupported TTS model.' };
  }

  const languageCode =
    typeof raw['language_code'] === 'string' && raw['language_code'].trim()
      ? raw['language_code'].trim()
      : DEFAULT_LANGUAGE_CODE;
  if (!ALLOWED_LANGUAGE_CODES.has(languageCode)) {
    return { ok: false, error: 'Unsupported language_code.' };
  }

  const rawSpeaker = typeof raw['speaker'] === 'string' ? raw['speaker'].trim() : '';
  if (rawSpeaker && !SPEAKER_PATTERN.test(rawSpeaker)) {
    return { ok: false, error: 'Invalid speaker identifier.' };
  }

  const rawMood =
    typeof raw['mood'] === 'string' && raw['mood'].trim() ? raw['mood'].trim().toLowerCase() : 'none';
  const mood = ALLOWED_MOODS.has(rawMood) ? rawMood : 'none';

  return {
    ok: true,
    value: { text, speaker: rawSpeaker || null, model, language_code: languageCode, mood },
  };
}

async function callUpstreamTts(
  apiKey: string,
  payload: Record<string, unknown>,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(SARVAM_TTS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-subscription-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

export async function handleTtsRequest(req: AuthRequest, res: Response): Promise<void> {
  if (!checkRateLimit(req, res)) return;
  if (!(await requireSarvamAccess(req, res))) return;

  const parsed = validateTtsPayload(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }

  const { text, model, language_code, mood } = parsed.value;
  let speaker = parsed.value.speaker || (await resolveSpeakerForLanguage(language_code));

  if (
    model === DEFAULT_MODEL &&
    cachedValidSpeakers &&
    !cachedValidSpeakers.has(speaker.toLowerCase())
  ) {
    speaker = await resolveSpeakerForLanguage(language_code);
  }

  const cacheKey = buildCacheKey(model, language_code, speaker, text, mood);
  const cachedAudio = await getCachedTts(cacheKey);
  if (cachedAudio) {
    res.setHeader('X-TTS-Cache', 'HIT');
    res.setHeader('X-TTS-Speaker', speaker);
    res.json({ audios: [cachedAudio] });
    return;
  }

  const apiKey = process.env['SARVAM_API_KEY']?.trim();
  if (!apiKey) {
    res.status(503).json({
      error: 'Sarvam TTS is not configured yet. Add SARVAM_API_KEY in AI Studio Secrets.',
    });
    return;
  }

  const userUid = req.user!.uid;
  let quota: { allowed: boolean; scope?: 'global' | 'user'; used: number; limit: number };
  try {
    quota = await reserveSarvamDailyQuota('tts', userUid);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Quota check failed.';
    res.status(503).json({ error: message });
    return;
  }

  if (!quota.allowed) {
    res.status(429).json({
      error:
        quota.scope === 'user'
          ? 'Your daily Sarvam voice limit has been reached. Try again tomorrow.'
          : 'Daily Sarvam voice limit reached. Try again tomorrow.',
    });
    return;
  }

  try {
    const prosody = MOOD_PROSODY[mood];
    const basePayload: Record<string, unknown> = { text, speaker, model, language_code };
    const fullPayload = prosody ? { ...basePayload, ...prosody } : basePayload;
    let upstream = await callUpstreamTts(apiKey, fullPayload);

    if (upstream.status === 400 && prosody) {
      // Retry without prosody fields if a speaker rejects them.
      upstream = await callUpstreamTts(apiKey, basePayload);
    }

    if (upstream.status === 400 && model === DEFAULT_MODEL) {
      const errText = await upstream.text();
      const catalog = extractValidSpeakersFromError(errText);
      if (catalog.length >= 5) {
        const speakerMap = buildSpeakerMapFromCatalog(catalog);
        const retrySpeaker = speakerMap[language_code] || FALLBACK_V4_SPEAKER;
        if (retrySpeaker !== speaker) {
          speaker = retrySpeaker;
          upstream = await callUpstreamTts(apiKey, { text, speaker, model, language_code });
        } else {
          await refundSarvamDailyQuota('tts', userUid);
          console.warn(`[tts] upstream status=400 model=${model} lang=${language_code}`);
          res.status(400).json({ error: 'Voice synthesis failed (HTTP 400).' });
          return;
        }
      } else {
        await refundSarvamDailyQuota('tts', userUid);
        console.warn(`[tts] upstream status=400 model=${model} lang=${language_code}`);
        res.status(400).json({ error: 'Voice synthesis failed (HTTP 400).' });
        return;
      }
    }

    if (!upstream.ok) {
      await refundSarvamDailyQuota('tts', userUid);
      console.warn(`[tts] upstream status=${upstream.status} model=${model} lang=${language_code}`);
      const status = upstream.status === 400 ? 400 : upstream.status === 429 ? 429 : 502;
      res.status(status).json({ error: `Voice synthesis failed (HTTP ${upstream.status}).` });
      return;
    }

    const data = (await upstream.json()) as { audios?: unknown };
    if (!Array.isArray(data.audios) || typeof data.audios[0] !== 'string' || !data.audios[0]) {
      await refundSarvamDailyQuota('tts', userUid);
      console.warn('[tts] upstream returned no audio array');
      res.status(502).json({ error: 'Voice service returned no audio.' });
      return;
    }

    const firstAudio = data.audios[0];
    const resolvedKey = buildCacheKey(model, language_code, speaker, text, mood);
    await saveCachedTts(resolvedKey, firstAudio);
    if (resolvedKey !== cacheKey) {
      await saveCachedTts(cacheKey, firstAudio);
    }

    console.info(
      `[tts] cache=MISS model=${model} lang=${language_code} mood=${mood} daily=${quota.used}/${quota.limit}`,
    );
    res.setHeader('X-TTS-Cache', 'MISS');
    res.setHeader('X-TTS-Speaker', speaker);
    res.json({ audios: data.audios.filter((item): item is string => typeof item === 'string') });
  } catch (err) {
    await refundSarvamDailyQuota('tts', userUid);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    console.warn(`[tts] request error=${isAbort ? 'timeout' : 'network'}`);
    res.status(isAbort ? 504 : 502).json({
      error: isAbort ? 'Voice request timed out.' : 'Could not reach the voice service.',
    });
  }
}

export async function transcribeAudioBuffer(
  buffer: Buffer,
  rawMimeType: string,
  userUid: string,
  rawMode = 'transcribe',
): Promise<{ transcript: string; languageCode: string; mode: string }> {
  const mimeType = normalizeMimeType(rawMimeType);
  const ext = AUDIO_EXT_BY_MIME[mimeType];
  if (!ext) {
    throw new Error('Unsupported audio format. Use WebM, MP4, M4A, MP3, OGG, WAV, or AAC.');
  }
  if (!buffer.length || buffer.length > MAX_STT_AUDIO_BYTES) {
    throw new Error('Voice note must be under 1 MB.');
  }

  const mode = ALLOWED_STT_MODES.has(rawMode) ? rawMode : 'transcribe';

  const apiKey = process.env['SARVAM_API_KEY']?.trim();
  if (!apiKey) {
    const err = new Error('Sarvam speech-to-text is not configured yet.');
    (err as Error & { status?: number }).status = 503;
    throw err;
  }

  const quota = await reserveSarvamDailyQuota('stt', userUid);
  if (!quota.allowed) {
    const err = new Error(
      quota.scope === 'user'
        ? 'Your daily Sarvam voice limit has been reached. Try again tomorrow.'
        : 'Daily Sarvam voice limit reached. Try again tomorrow.',
    );
    (err as Error & { status?: number }).status = 429;
    throw err;
  }

  const form = new FormData();
  const audioBytes = new Uint8Array(buffer);
  form.append('file', new Blob([audioBytes], { type: mimeType }), `pulse.${ext}`);
  form.append('model', 'saaras:v4');
  form.append('language_code', 'unknown');
  form.append('mode', mode);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STT_TIMEOUT_MS);

  try {
    const upstream = await fetch(SARVAM_STT_URL, {
      method: 'POST',
      headers: {
        'api-subscription-key': apiKey,
      },
      body: form,
      signal: controller.signal,
    });

    if (!upstream.ok) {
      await refundSarvamDailyQuota('stt', userUid);
      console.warn(`[stt] upstream status=${upstream.status} mode=${mode}`);
      const err = new Error(`Transcription failed (HTTP ${upstream.status}).`);
      (err as Error & { status?: number }).status =
        upstream.status === 400 ? 400 : upstream.status === 429 ? 429 : 502;
      throw err;
    }

    const data = (await upstream.json()) as { transcript?: unknown; language_code?: unknown };
    const transcript = typeof data.transcript === 'string' ? data.transcript.trim() : '';
    const languageCode =
      typeof data.language_code === 'string' && ALLOWED_LANGUAGE_CODES.has(data.language_code)
        ? data.language_code
        : 'unknown';

    console.info(`[stt] model=saaras:v4 mode=${mode} lang=${languageCode} daily=${quota.used}/${quota.limit}`);
    return { transcript, languageCode, mode };
  } catch (err) {
    if (err instanceof Error && 'status' in err) throw err;
    await refundSarvamDailyQuota('stt', userUid);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    console.warn(`[stt] request error=${isAbort ? 'timeout' : 'network'}`);
    const wrapped = new Error(
      isAbort ? 'Transcription timed out.' : 'Could not reach the transcription service.',
    );
    (wrapped as Error & { status?: number }).status = isAbort ? 504 : 502;
    throw wrapped;
  } finally {
    clearTimeout(timeout);
  }
}

export async function handleTranslateRequest(req: AuthRequest, res: Response): Promise<void> {
  if (!checkRateLimit(req, res)) return;
  if (!(await requireSarvamAccess(req, res))) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const text = typeof body['text'] === 'string' ? body['text'].trim() : '';
  const targetLang =
    typeof body['target_language_code'] === 'string' ? body['target_language_code'].trim() : '';
  const rawSource =
    typeof body['source_language_code'] === 'string' && body['source_language_code'].trim()
      ? body['source_language_code'].trim()
      : 'auto';
  const rawMode =
    typeof body['mode'] === 'string' && body['mode'].trim() ? body['mode'].trim().toLowerCase() : '';
  const requestedMode = ALLOWED_TRANSLATE_MODES.has(rawMode) ? rawMode : '';

  if (!text) {
    res.status(400).json({ error: 'text is required.' });
    return;
  }
  if (text.length > MAX_TRANSLATE_LENGTH) {
    res.status(400).json({ error: `text must be ${MAX_TRANSLATE_LENGTH} characters or fewer.` });
    return;
  }
  if (!ALLOWED_LANGUAGE_CODES.has(targetLang)) {
    res.status(400).json({ error: 'Unsupported target_language_code.' });
    return;
  }
  if (rawSource !== 'auto' && !ALLOWED_LANGUAGE_CODES.has(rawSource)) {
    res.status(400).json({ error: 'Unsupported source_language_code.' });
    return;
  }

  // Use mayura:v1 when a conversational/heritage style mode is selected and text fits its 1,000-char limit.
  const useMayura = Boolean(requestedMode) && text.length <= MAX_MAYURA_LENGTH;
  const model = useMayura ? 'mayura:v1' : 'sarvam-translate:v1';
  const mode = useMayura ? requestedMode : 'formal';

  const speaker = await resolveSpeakerForLanguage(targetLang);

  if (rawSource === targetLang) {
    res.setHeader('X-Translate-Cache', 'SAME');
    res.json({
      translated_text: text,
      source_language_code: rawSource,
      target_language_code: targetLang,
      model,
      mode,
      speaker,
      cached: true,
    });
    return;
  }

  const cacheKey = buildTranslationCacheKey(model, mode, rawSource, targetLang, text);
  const cached = await getCachedTranslation(cacheKey);
  if (cached) {
    res.setHeader('X-Translate-Cache', 'HIT');
    res.json({
      translated_text: cached,
      source_language_code: rawSource,
      target_language_code: targetLang,
      model,
      mode,
      speaker,
      cached: true,
    });
    return;
  }

  const apiKey = process.env['SARVAM_API_KEY']?.trim();
  if (!apiKey) {
    res.status(503).json({
      error: 'Sarvam translation is not configured yet. Add SARVAM_API_KEY in AI Studio Secrets.',
    });
    return;
  }

  const userUid = req.user!.uid;
  let quota: { allowed: boolean; scope?: 'global' | 'user'; used: number; limit: number };
  try {
    quota = await reserveSarvamDailyQuota('translate', userUid);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Quota check failed.';
    res.status(503).json({ error: message });
    return;
  }

  if (!quota.allowed) {
    res.status(429).json({
      error:
        quota.scope === 'user'
          ? 'Your daily Sarvam voice limit has been reached. Try again tomorrow.'
          : 'Daily Sarvam voice limit reached. Try again tomorrow.',
    });
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const payload: Record<string, unknown> = {
      input: text,
      source_language_code: rawSource,
      target_language_code: targetLang,
      model,
    };
    if (useMayura) {
      payload['mode'] = mode;
    }

    const upstream = await fetch(SARVAM_TRANSLATE_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-subscription-key': apiKey,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!upstream.ok) {
      await refundSarvamDailyQuota('translate', userUid);
      console.warn(`[translate] upstream status=${upstream.status} model=${model} target=${targetLang}`);
      const status = upstream.status === 400 ? 400 : upstream.status === 429 ? 429 : 502;
      res.status(status).json({ error: `Translation failed (HTTP ${upstream.status}).` });
      return;
    }

    const data = (await upstream.json()) as {
      translated_text?: unknown;
      source_language_code?: unknown;
    };
    const translatedText =
      typeof data.translated_text === 'string' ? data.translated_text.trim() : '';
    if (!translatedText) {
      await refundSarvamDailyQuota('translate', userUid);
      res.status(502).json({ error: 'Translation service returned empty text.' });
      return;
    }

    const detectedSource =
      typeof data.source_language_code === 'string' && data.source_language_code
        ? data.source_language_code
        : rawSource;

    await saveCachedTranslation(cacheKey, translatedText);
    console.info(
      `[translate] cache=MISS model=${model} mode=${mode} target=${targetLang} daily=${quota.used}/${quota.limit}`,
    );
    res.setHeader('X-Translate-Cache', 'MISS');
    res.json({
      translated_text: translatedText,
      source_language_code: detectedSource,
      target_language_code: targetLang,
      model,
      mode,
      speaker,
      cached: false,
    });
  } catch (err) {
    await refundSarvamDailyQuota('translate', userUid);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    console.warn(`[translate] request error=${isAbort ? 'timeout' : 'network'}`);
    res.status(isAbort ? 504 : 502).json({
      error: isAbort ? 'Translation request timed out.' : 'Could not reach the translation service.',
    });
  } finally {
    clearTimeout(timeout);
  }
}

export function splitIntoTtsChunks(text: string, maxChars = MAX_RECAP_CHUNK_CHARS): string[] {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const sentences = cleaned.split(/(?<=[.!?।])\s+/).map((s) => s.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = '';

  const pushLongSentence = (sentence: string) => {
    const words = sentence.split(/\s+/);
    let piece = '';
    for (const w of words) {
      const next = piece ? `${piece} ${w}` : w;
      if (next.length > maxChars && piece) {
        chunks.push(piece);
        piece = w;
      } else {
        piece = next.slice(0, maxChars);
      }
    }
    if (piece) chunks.push(piece);
  };

  for (const sentence of sentences) {
    if (sentence.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      pushLongSentence(sentence);
      continue;
    }
    const candidate = current ? `${current} ${sentence}` : sentence;
    if (candidate.length > maxChars && current) {
      chunks.push(current);
      current = sentence;
    } else {
      current = candidate;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export interface RecapPulseInput {
  from: string;
  text: string;
}

export async function handleRecapRequest(
  req: AuthRequest,
  res: Response,
  loadDefaultPulses: () => Promise<RecapPulseInput[]>,
): Promise<void> {
  if (!checkRateLimit(req, res)) return;
  if (!(await requireSarvamAccess(req, res))) return;

  const body = (req.body ?? {}) as Record<string, unknown>;
  const languageCode =
    typeof body['language_code'] === 'string' && body['language_code'].trim()
      ? body['language_code'].trim()
      : DEFAULT_LANGUAGE_CODE;
  if (!ALLOWED_LANGUAGE_CODES.has(languageCode)) {
    res.status(400).json({ error: 'Unsupported language_code.' });
    return;
  }

  const rawSpeaker = typeof body['speaker'] === 'string' ? body['speaker'].trim() : '';
  if (rawSpeaker && !SPEAKER_PATTERN.test(rawSpeaker)) {
    res.status(400).json({ error: 'Invalid speaker identifier.' });
    return;
  }

  let items: RecapPulseInput[] = [];
  if (Array.isArray(body['pulses']) && body['pulses'].length > 0) {
    items = body['pulses']
      .slice(0, MAX_RECAP_PULSES)
      .map((entry) => {
        if (!entry || typeof entry !== 'object') return null;
        const obj = entry as Record<string, unknown>;
        const from =
          typeof obj['from'] === 'string' && obj['from'].trim()
            ? obj['from'].trim().slice(0, 60)
            : 'Family';
        const text =
          typeof obj['text'] === 'string' && obj['text'].trim()
            ? obj['text'].trim().slice(0, 400)
            : '';
        if (!text) return null;
        return { from, text };
      })
      .filter((x): x is RecapPulseInput => x !== null);
  } else {
    items = (await loadDefaultPulses()).slice(0, MAX_RECAP_PULSES);
  }

  if (items.length === 0) {
    res.status(400).json({ error: 'No family updates found yet. Send a pulse first!' });
    return;
  }

  const apiKey = process.env['SARVAM_API_KEY']?.trim();
  if (!apiKey) {
    res.status(503).json({
      error: 'Sarvam recap is not configured yet. Add SARVAM_API_KEY in AI Studio Secrets.',
    });
    return;
  }

  const userUid = req.user!.uid;
  let quota: { allowed: boolean; scope?: 'global' | 'user'; used: number; limit: number };
  try {
    quota = await reserveSarvamDailyQuota('recap', userUid);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Quota check failed.';
    res.status(503).json({ error: message });
    return;
  }

  if (!quota.allowed) {
    res.status(429).json({
      error:
        quota.scope === 'user'
          ? 'Your daily Sarvam voice limit has been reached. Try again tomorrow.'
          : 'Daily Sarvam voice limit reached. Try again tomorrow.',
    });
    return;
  }

  const langName = LANG_DISPLAY_NAMES[languageCode] || 'Indian English';
  const digest = items.map((p) => `- ${p.from}: ${stripInlineTags(p.text)}`).join('\n');

  const systemPrompt = [
    `You host a warm, affectionate Sunday family radio recap called Famday Pulse.`,
    `Write a ~45-second spoken script (90 to 120 words, split into short natural sentences) in ${langName} (${languageCode}).`,
    languageCode === 'en-IN'
      ? 'Write natural Indian English.'
      : `Write all ${langName} words in native script (not Romanized transliteration).`,
    'Do NOT use markdown, hashtags, emojis, bullet points, wrapping quotes, or stage directions/tags like <happy> or [LAUGH].',
    'Mention the highlights warmly and end with a gentle nudge inviting everyone to call each other today.',
  ].join(' ');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), RECAP_TIMEOUT_MS);

  try {
    // Step 1: Script generation via sarvam-105b on v2/chat/completions
    const chatRes = await fetch(SARVAM_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'api-subscription-key': apiKey,
      },
      body: JSON.stringify({
        model: 'sarvam-105b',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: `Here are this week's family updates:\n${digest}` },
        ],
        temperature: 0.7,
        max_tokens: 900,
      }),
      signal: controller.signal,
    });

    if (!chatRes.ok) {
      await refundSarvamDailyQuota('recap', userUid);
      console.warn(`[recap] chat upstream status=${chatRes.status} lang=${languageCode}`);
      const status = chatRes.status === 400 ? 400 : chatRes.status === 429 ? 429 : 502;
      res.status(status).json({ error: `Could not write Sunday recap (HTTP ${chatRes.status}).` });
      return;
    }

    const chatData = (await chatRes.json()) as {
      choices?: Array<{ message?: { content?: unknown } }>;
    };
    const rawContent = chatData.choices?.[0]?.message?.content;
    const rawScript = typeof rawContent === 'string' ? rawContent.trim() : '';
    const script = stripInlineTags(
      rawScript
        .replace(/^["'“”]+|["'“”]+$/g, '')
        .replace(/[*_`#]+/g, '')
        .trim(),
    );

    if (!script) {
      await refundSarvamDailyQuota('recap', userUid);
      res.status(502).json({ error: 'Recap script came back empty.' });
      return;
    }

    // Step 2: Sentence-boundary chunking (<= 460 chars) + MP3 TTS concatenation
    const chunks = splitIntoTtsChunks(script, MAX_RECAP_CHUNK_CHARS);
    if (chunks.length === 0) {
      await refundSarvamDailyQuota('recap', userUid);
      res.status(502).json({ error: 'Recap script could not be split for speech.' });
      return;
    }

    let speaker = rawSpeaker || (await resolveSpeakerForLanguage(languageCode));
    if (cachedValidSpeakers && !cachedValidSpeakers.has(speaker.toLowerCase())) {
      speaker = await resolveSpeakerForLanguage(languageCode);
    }

    const mp3Buffers: Buffer[] = [];
    for (const chunk of chunks) {
      let ttsRes = await callUpstreamTts(
        apiKey,
        {
          text: chunk,
          model: DEFAULT_MODEL,
          language_code: languageCode,
          speaker,
          output_audio_codec: 'mp3',
        },
        RECAP_TIMEOUT_MS,
      );

      if (ttsRes.status === 400) {
        const errText = await ttsRes.text();
        const catalog = extractValidSpeakersFromError(errText);
        if (catalog.length >= 5) {
          const speakerMap = buildSpeakerMapFromCatalog(catalog);
          const retrySpeaker = speakerMap[languageCode] || FALLBACK_V4_SPEAKER;
          if (retrySpeaker !== speaker) {
            speaker = retrySpeaker;
            ttsRes = await callUpstreamTts(
              apiKey,
              {
                text: chunk,
                model: DEFAULT_MODEL,
                language_code: languageCode,
                speaker,
                output_audio_codec: 'mp3',
              },
              RECAP_TIMEOUT_MS,
            );
          }
        } else {
          await refundSarvamDailyQuota('recap', userUid);
          console.warn(`[recap] tts upstream status=400 lang=${languageCode}`);
          res.status(400).json({ error: 'Recap voice synthesis failed (HTTP 400).' });
          return;
        }
      }

      if (!ttsRes.ok) {
        await refundSarvamDailyQuota('recap', userUid);
        console.warn(`[recap] tts upstream status=${ttsRes.status} lang=${languageCode}`);
        const status = ttsRes.status === 429 ? 429 : 502;
        res.status(status).json({ error: `Recap voice synthesis failed (HTTP ${ttsRes.status}).` });
        return;
      }

      const ttsData = (await ttsRes.json()) as { audios?: unknown };
      const b64 = Array.isArray(ttsData.audios) && typeof ttsData.audios[0] === 'string'
        ? ttsData.audios[0]
        : '';
      if (!b64) {
        await refundSarvamDailyQuota('recap', userUid);
        res.status(502).json({ error: 'Recap voice synthesis returned empty audio.' });
        return;
      }
      mp3Buffers.push(Buffer.from(b64, 'base64'));
    }

    const combinedBase64 = Buffer.concat(mp3Buffers).toString('base64');
    const wordCount = script.split(/\s+/).filter(Boolean).length;
    const durationEstimate = Math.max(8, Math.round(wordCount / 2.4));

    console.info(
      `[recap] model=sarvam-105b+bulbul:v4-flash lang=${languageCode} chunks=${chunks.length} daily=${quota.used}/${quota.limit}`,
    );

    res.json({
      script,
      audio_data_url: `data:audio/mpeg;base64,${combinedBase64}`,
      duration_estimate: durationEstimate,
      chunks_count: chunks.length,
      language_code: languageCode,
      speaker,
    });
  } catch (err) {
    await refundSarvamDailyQuota('recap', userUid);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    console.warn(`[recap] request error=${isAbort ? 'timeout' : 'network'}`);
    res.status(isAbort ? 504 : 502).json({
      error: isAbort ? 'Sunday recap timed out.' : 'Could not reach the recap service.',
    });
  } finally {
    clearTimeout(timeout);
  }
}
