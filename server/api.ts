import crypto from 'node:crypto';
import { and, desc, eq, isNull, or } from 'drizzle-orm';
import { Router, type Response } from 'express';
import multer from 'multer';
import { db } from '../src/db/index.ts';
import { calls, circles, members, pulses, users } from '../src/db/schema.ts';
import type { AuthRequest } from '../src/middleware/auth.ts';
import { mediaStorage } from './media-storage.ts';
import {
  ALLOWED_LANGUAGE_CODES,
  ALLOWED_STT_MODES,
  checkRateLimit,
  handleRecapRequest,
  isUserAllowedForSarvam,
  MAX_STT_AUDIO_BYTES,
  requireSarvamAccess,
  transcribeAudioBuffer,
} from './sarvam.ts';

const uploadAudio = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_STT_AUDIO_BYTES, files: 1 },
});

const DAY_MS = 86_400_000;
const SPEAKER_PATTERN = /^[a-z0-9_]{2,64}$/i;
const DEFAULT_SPEAKER = 'shubh_enhi_companion';
const MAX_BODY_LENGTH = 380;
const MAX_SPOKEN_LENGTH = 500;
const MAX_TITLE_LENGTH = 80;
const MAX_NAME_LENGTH = 60;
const MAX_CITY_LENGTH = 60;
const MAX_TAG_LENGTH = 40;
const MAX_PHONE_LENGTH = 30;
const MAX_DURATION_S = 30;

type UserRow = typeof users.$inferSelect;
type CircleRow = typeof circles.$inferSelect;
type MemberRow = typeof members.$inferSelect;

function isValidTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function cleanText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, maxLen);
}

const BIRTHDAY_PATTERN = /^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const MAX_DAYS_PER_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function parseBirthday(value: unknown): { ok: true; value: string | null } | { ok: false; error: string } {
  if (value === null || value === undefined || value === '') return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false, error: 'Birthday must be in MM-DD format.' };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  if (!BIRTHDAY_PATTERN.test(trimmed)) {
    return { ok: false, error: 'Birthday must be in MM-DD format (e.g. 04-19).' };
  }
  const month = Number(trimmed.slice(0, 2));
  const day = Number(trimmed.slice(3, 5));
  if (day > MAX_DAYS_PER_MONTH[month - 1]) {
    return { ok: false, error: 'That birthday date does not exist.' };
  }
  return { ok: true, value: trimmed };
}

function parseHiddenFrom(rawJson: string | null | undefined): string[] {
  if (!rawJson) return [];
  try {
    const parsed = JSON.parse(rawJson);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function isUniqueViolation(err: unknown): boolean {
  const cause =
    err && typeof err === 'object' && 'cause' in err ? (err as { cause?: unknown }).cause : null;
  const code =
    (err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : null) ||
    (cause && typeof cause === 'object' && 'code' in cause
      ? (cause as { code?: unknown }).code
      : null);
  return code === '23505';
}

function generateInviteCode(): string {
  return crypto.randomBytes(18).toString('base64url');
}

function buildInviteUrl(req: AuthRequest, code: string): string {
  const appUrl = process.env['APP_URL']?.trim().replace(/\/+$/, '');
  const base = appUrl && appUrl.startsWith('http') ? appUrl : `${req.protocol}://${req.get('host')}`;
  return `${base}/?invite=${encodeURIComponent(code)}`;
}

async function getOrCreateUser(req: AuthRequest): Promise<UserRow> {
  const uid = req.user!.uid;
  const email = (req.user!.email || '').trim().toLowerCase();
  const displayName =
    (typeof req.user!.name === 'string' && req.user!.name.trim()) ||
    email.split('@')[0] ||
    'Member';

  try {
    const [row] = await db
      .insert(users)
      .values({ uid, email, displayName })
      .onConflictDoUpdate({
        target: users.uid,
        set: { email, displayName },
      })
      .returning();
    return row;
  } catch (error) {
    console.error('[users] upsert failed:', error);
    throw new Error('Could not load your account.', { cause: error });
  }
}

async function getCirclesForUser(userId: number): Promise<CircleRow[]> {
  try {
    const owned = await db.select().from(circles).where(eq(circles.ownerUserId, userId));
    const joinedRows = await db
      .select({ circle: circles })
      .from(members)
      .innerJoin(circles, eq(members.circleId, circles.id))
      .where(eq(members.userId, userId));

    const byId = new Map<string, CircleRow>();
    for (const c of owned) byId.set(c.id, c);
    for (const row of joinedRows) byId.set(row.circle.id, row.circle);
    return [...byId.values()];
  } catch (error) {
    console.error('[circles] list failed:', error);
    throw new Error('Could not load your circles.', { cause: error });
  }
}

async function getActiveCircleContext(me: UserRow): Promise<{
  circle: CircleRow | null;
  circles: CircleRow[];
  isOwner: boolean;
  myMember: MemberRow | null;
}> {
  const list = await getCirclesForUser(me.id);
  if (list.length === 0) {
    return { circle: null, circles: [], isOwner: false, myMember: null };
  }
  const active =
    (me.activeCircleId && list.find((c) => c.id === me.activeCircleId)) || list[0];
  const [myMember] = await db
    .select()
    .from(members)
    .where(and(eq(members.circleId, active.id), eq(members.userId, me.id)))
    .limit(1);

  return {
    circle: active,
    circles: list,
    isOwner: active.ownerUserId === me.id,
    myMember: myMember ?? null,
  };
}

function sendError(res: Response, status: number, error: string): void {
  res.status(status).json({ error });
}

function sundayOf(date: Date): Date {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 12);
  d.setDate(d.getDate() + ((7 - d.getDay()) % 7));
  return d;
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function canViewPulse(
  p: typeof pulses.$inferSelect,
  me: UserRow,
  myMember: MemberRow | null,
): boolean {
  if (p.authorUserId === me.id) return true; // Author always sees their own pulse
  if (p.revealAt && new Date(p.revealAt).getTime() > Date.now()) return false; // Time-locked surprise
  const hidden = parseHiddenFrom(p.hiddenFromMemberIds);
  if (myMember && hidden.includes(myMember.id)) return false; // Excluded from seeing this pulse
  if (p.toMemberId === null) return true; // Whole Family
  if (myMember && p.toMemberId === myMember.id) return true; // Sent directly to me
  return false;
}

function computeStreakFromDates(dates: Date[]) {
  const now = new Date();
  const thisSunday = sundayOf(now);
  const doneKeys = new Set(dates.map((d) => dayKey(sundayOf(d))));
  const sentThisSunday = doneKeys.has(dayKey(thisSunday));

  let streakWeeks = 0;
  let cursor = new Date(thisSunday);
  if (!sentThisSunday) cursor.setDate(cursor.getDate() - 7);
  while (doneKeys.has(dayKey(cursor))) {
    streakWeeks += 1;
    cursor = new Date(cursor);
    cursor.setDate(cursor.getDate() - 7);
  }

  return {
    streakWeeks,
    sentThisSunday,
    thisSunday: thisSunday.toISOString(),
    completedSundays: [...doneKeys],
  };
}

export const apiRouter = Router();

// Account profile + active circle summary.
apiRouter.get('/me', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    const circleMembers = ctx.circle
      ? await db
          .select({
            id: members.id,
            name: members.name,
            tag: members.tag,
            city: members.city,
            tz: members.tz,
            phone: members.phone,
            birthday: members.birthday,
            speaker: members.speaker,
            role: members.role,
            linked: members.userId,
          })
          .from(members)
          .where(eq(members.circleId, ctx.circle.id))
          .orderBy(members.createdAt)
      : [];

    res.json({
      user: {
        id: me.id,
        email: me.email,
        displayName: me.displayName,
        preferredLanguage: me.preferredLanguage,
      },
      circle: ctx.circle
        ? {
            id: ctx.circle.id,
            name: ctx.circle.name,
            inviteCode: ctx.isOwner ? ctx.circle.inviteCode : undefined,
            inviteUrl: ctx.isOwner ? buildInviteUrl(req, ctx.circle.inviteCode) : undefined,
            memberCount: circleMembers.length,
          }
        : null,
      circles: ctx.circles.map((c) => ({ id: c.id, name: c.name, isOwner: c.ownerUserId === me.id })),
      isOwner: ctx.isOwner,
      myMember: ctx.myMember
        ? {
            id: ctx.myMember.id,
            name: ctx.myMember.name,
            tag: ctx.myMember.tag,
            city: ctx.myMember.city,
            tz: ctx.myMember.tz,
          }
        : null,
      members: circleMembers.map((m) => ({
        id: m.id,
        name: m.name,
        tag: m.tag,
        city: m.city,
        tz: m.tz,
        phone: m.phone || '',
        birthday: m.birthday || '',
        speaker: m.speaker,
        role: m.role,
        linked: m.linked !== null,
      })),
    });
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Failed to load profile.');
  }
});

// Update member preferences (e.g., preferred language across the 11 Sarvam languages).
apiRouter.patch('/me/preferences', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const lang = cleanText(body['preferredLanguage'], 16);
    if (!ALLOWED_LANGUAGE_CODES.has(lang)) {
      sendError(res, 400, 'Unsupported language preference.');
      return;
    }
    await db.update(users).set({ preferredLanguage: lang }).where(eq(users.id, me.id));
    res.json({ preferredLanguage: lang });
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Failed to update preferences.');
  }
});

// Create a brand new EMPTY real circle (no demo members inserted).
apiRouter.post('/circles', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = cleanText(body['name'], MAX_NAME_LENGTH);
    if (!name) {
      sendError(res, 400, 'Circle name is required.');
      return;
    }

    const id = `c-${crypto.randomBytes(10).toString('base64url')}`;
    const inviteCode = generateInviteCode();

    const [created] = await db
      .insert(circles)
      .values({ id, name, ownerUserId: me.id, inviteCode })
      .returning();

    await db.update(users).set({ activeCircleId: created.id }).where(eq(users.id, me.id));

    res.status(201).json({
      id: created.id,
      name: created.name,
      inviteCode: created.inviteCode,
      inviteUrl: buildInviteUrl(req, created.inviteCode),
      memberCount: 0,
    });
  } catch (err) {
    console.error('[circles] create failed:', err);
    sendError(res, 500, 'Could not create family circle.');
  }
});

// Switch active circle (caller must own or be a linked member of that circle).
apiRouter.post('/circles/active', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const circleId = cleanText(body['circleId'], 64);
    const myCircles = await getCirclesForUser(me.id);
    if (!myCircles.some((c) => c.id === circleId)) {
      sendError(res, 404, 'Circle not found.');
      return;
    }
    await db.update(users).set({ activeCircleId: circleId }).where(eq(users.id, me.id));
    res.status(204).end();
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Could not switch circle.');
  }
});

// GET /api/circle/members — AGENTS.md Member[] contract (returns [] when real circle is empty).
apiRouter.get('/circle/members', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      res.json([]);
      return;
    }

    const memberRows = await db
      .select()
      .from(members)
      .where(eq(members.circleId, ctx.circle.id))
      .orderBy(members.createdAt);

    if (memberRows.length === 0) {
      res.json([]);
      return;
    }

    const circlePulses = (
      await db
        .select()
        .from(pulses)
        .where(eq(pulses.circleId, ctx.circle.id))
        .orderBy(desc(pulses.createdAt))
    ).filter((p) => canViewPulse(p, me, ctx.myMember));

    const circleCalls = await db
      .select()
      .from(calls)
      .where(and(eq(calls.circleId, ctx.circle.id), eq(calls.callerUserId, me.id)))
      .orderBy(desc(calls.calledAt));

    const now = Date.now();
    const formatted = memberRows.map((m) => {
      const latestPulse = circlePulses.find(
        (p) => p.fromMemberId === m.id || (m.userId !== null && p.authorUserId === m.userId),
      );
      const latestCall = circleCalls.find((c) => c.memberId === m.id);
      const latestAt = latestCall?.calledAt || latestPulse?.createdAt || m.createdAt;
      const daysAgo = Math.max(0, Math.round((now - new Date(latestAt).getTime()) / DAY_MS));
      const contact = latestCall ? 'called' : latestPulse ? 'new' : 'messaged';

      return {
        id: m.id,
        name: m.name,
        tag: m.tag,
        city: m.city,
        tz: m.tz,
        contact,
        daysAgo,
        speaker: latestPulse?.speaker || m.speaker,
        text: latestPulse ? latestPulse.transcript || latestPulse.body || 'Voice note' : '',
        transcript: latestPulse?.transcript || null,
        sourceLanguage: latestPulse?.sourceLanguage || null,
        audio: latestPulse?.mediaId ? `/api/media/${encodeURIComponent(latestPulse.mediaId)}` : null,
        phone: m.phone || '',
        birthday: m.birthday || '',
        linked: m.userId !== null,
        latestPulseId: latestPulse?.id || null,
        latestPulseAt: latestPulse?.createdAt || null,
        latestCallAt: latestCall?.calledAt || null,
        duration: latestPulse?.durationS || null,
        peaks: latestPulse?.peaks ? (JSON.parse(latestPulse.peaks) as number[]) : null,
      };
    });

    res.json(formatted);
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Failed to load family members.');
  }
});

// Owner adds a member to their active circle.
apiRouter.post('/circle/members', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      sendError(res, 400, 'Create a circle first.');
      return;
    }
    if (!ctx.isOwner) {
      sendError(res, 403, 'Only the circle owner can add members.');
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const name = cleanText(body['name'], MAX_NAME_LENGTH);
    const tag = cleanText(body['tag'], MAX_TAG_LENGTH) || 'Family';
    const city = cleanText(body['city'], MAX_CITY_LENGTH);
    const tz = cleanText(body['tz'], 64) || 'Asia/Kolkata';
    const phone = cleanText(body['phone'], MAX_PHONE_LENGTH) || null;
    const birthdayParsed = parseBirthday(body['birthday']);
    if (!birthdayParsed.ok) {
      sendError(res, 400, birthdayParsed.error);
      return;
    }
    const rawSpeaker = cleanText(body['speaker'], 64) || DEFAULT_SPEAKER;

    if (!name || !city) {
      sendError(res, 400, 'Name and city are required.');
      return;
    }
    if (!isValidTimeZone(tz)) {
      sendError(res, 400, 'Invalid IANA time zone.');
      return;
    }
    if (!SPEAKER_PATTERN.test(rawSpeaker)) {
      sendError(res, 400, 'Invalid speaker identifier.');
      return;
    }

    const id = `mem-${crypto.randomBytes(8).toString('base64url')}`;
    const [created] = await db
      .insert(members)
      .values({
        id,
        circleId: ctx.circle.id,
        userId: null,
        name,
        tag,
        city,
        tz,
        phone,
        birthday: birthdayParsed.value,
        speaker: rawSpeaker,
        role: 'member',
      })
      .returning();

    res.status(201).json({
      id: created.id,
      name: created.name,
      tag: created.tag,
      city: created.city,
      tz: created.tz,
      phone: created.phone || '',
      birthday: created.birthday || '',
      speaker: created.speaker,
      role: created.role,
      linked: false,
    });
  } catch (err) {
    console.error('[members] add failed:', err);
    sendError(res, 500, 'Could not add member.');
  }
});

// Owner edits a member in their active circle.
apiRouter.patch('/circle/members/:id', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle || !ctx.isOwner) {
      sendError(res, 403, 'Only the circle owner can edit members.');
      return;
    }

    const memberId = cleanText(req.params['id'], 80);
    const [existing] = await db
      .select()
      .from(members)
      .where(and(eq(members.id, memberId), eq(members.circleId, ctx.circle.id)))
      .limit(1);
    if (!existing) {
      sendError(res, 404, 'Member not found.');
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const updates: Partial<typeof members.$inferInsert> = {};

    if ('name' in body) {
      const name = cleanText(body['name'], MAX_NAME_LENGTH);
      if (!name) return sendError(res, 400, 'Name cannot be empty.');
      updates.name = name;
    }
    if ('tag' in body) {
      const tag = cleanText(body['tag'], MAX_TAG_LENGTH);
      if (!tag) return sendError(res, 400, 'Relationship tag cannot be empty.');
      updates.tag = tag;
    }
    if ('city' in body) {
      const city = cleanText(body['city'], MAX_CITY_LENGTH);
      if (!city) return sendError(res, 400, 'City cannot be empty.');
      updates.city = city;
    }
    if ('tz' in body) {
      const tz = cleanText(body['tz'], 64);
      if (!isValidTimeZone(tz)) return sendError(res, 400, 'Invalid IANA time zone.');
      updates.tz = tz;
    }
    if ('phone' in body) {
      updates.phone = cleanText(body['phone'], MAX_PHONE_LENGTH) || null;
    }
    if ('birthday' in body) {
      const birthdayParsed = parseBirthday(body['birthday']);
      if (!birthdayParsed.ok) return sendError(res, 400, birthdayParsed.error);
      updates.birthday = birthdayParsed.value;
    }
    if ('speaker' in body) {
      const speaker = cleanText(body['speaker'], 64);
      if (!SPEAKER_PATTERN.test(speaker)) return sendError(res, 400, 'Invalid speaker identifier.');
      updates.speaker = speaker;
    }

    if (Object.keys(updates).length === 0) {
      sendError(res, 400, 'No valid fields provided.');
      return;
    }

    const [updated] = await db
      .update(members)
      .set(updates)
      .where(and(eq(members.id, memberId), eq(members.circleId, ctx.circle.id)))
      .returning();

    res.json({
      id: updated.id,
      name: updated.name,
      tag: updated.tag,
      city: updated.city,
      tz: updated.tz,
      phone: updated.phone || '',
      birthday: updated.birthday || '',
      speaker: updated.speaker,
      role: updated.role,
      linked: updated.userId !== null,
    });
  } catch (err) {
    console.error('[members] edit failed:', err);
    sendError(res, 500, 'Could not update member.');
  }
});

// Owner removes a member from their active circle.
apiRouter.delete('/circle/members/:id', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle || !ctx.isOwner) {
      sendError(res, 403, 'Only the circle owner can remove members.');
      return;
    }

    const memberId = cleanText(req.params['id'], 80);
    const deleted = await db
      .delete(members)
      .where(and(eq(members.id, memberId), eq(members.circleId, ctx.circle.id)))
      .returning({ id: members.id });

    if (deleted.length === 0) {
      sendError(res, 404, 'Member not found.');
      return;
    }
    res.status(204).end();
  } catch (err) {
    console.error('[members] delete failed:', err);
    sendError(res, 500, 'Could not remove member.');
  }
});

// Owner generates or rotates invite link.
apiRouter.post('/circle/invite', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle || !ctx.isOwner) {
      sendError(res, 403, 'Only the circle owner can manage invite links.');
      return;
    }

    const inviteCode = generateInviteCode();
    await db
      .update(circles)
      .set({ inviteCode })
      .where(and(eq(circles.id, ctx.circle.id), eq(circles.ownerUserId, me.id)));

    res.json({
      inviteCode,
      inviteUrl: buildInviteUrl(req, inviteCode),
    });
  } catch (err) {
    console.error('[invite] rotate failed:', err);
    sendError(res, 500, 'Could not generate invite link.');
  }
});

// Signed-in user previews circle name & unlinked member entries before joining.
apiRouter.get('/circle/invite/:code', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const code = cleanText(req.params['code'], 64);
    if (!code) {
      sendError(res, 400, 'Invite code is required.');
      return;
    }

    const [circle] = await db
      .select()
      .from(circles)
      .where(eq(circles.inviteCode, code))
      .limit(1);
    if (!circle) {
      sendError(res, 404, 'This invite link is invalid or has been replaced.');
      return;
    }

    const [existingLink] = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.circleId, circle.id), eq(members.userId, me.id)))
      .limit(1);

    const unlinkedMembers = await db
      .select({
        id: members.id,
        name: members.name,
        tag: members.tag,
        city: members.city,
      })
      .from(members)
      .where(and(eq(members.circleId, circle.id), isNull(members.userId)))
      .orderBy(members.createdAt);

    res.json({
      circleName: circle.name,
      alreadyMember: circle.ownerUserId === me.id || Boolean(existingLink),
      unlinkedMembers,
    });
  } catch (err) {
    console.error('[invite] preview failed:', err);
    sendError(res, 500, 'Could not look up invite.');
  }
});

// Invited user joins a circle by linking their account to an unlinked member OR creating a new entry.
apiRouter.post('/circle/join', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const code = cleanText(body['inviteCode'], 64);
    const memberId = cleanText(body['memberId'], 80);

    if (!code) {
      sendError(res, 400, 'Invite code is required.');
      return;
    }

    const [circle] = await db
      .select()
      .from(circles)
      .where(eq(circles.inviteCode, code))
      .limit(1);
    if (!circle) {
      sendError(res, 404, 'This invite link is invalid or has been replaced.');
      return;
    }

    if (memberId) {
      // Atomic link only if that member entry is still unlinked.
      const linked = await db
        .update(members)
        .set({ userId: me.id })
        .where(
          and(
            eq(members.id, memberId),
            eq(members.circleId, circle.id),
            isNull(members.userId),
          ),
        )
        .returning({ id: members.id, name: members.name });

      if (linked.length === 0) {
        sendError(res, 409, 'That member entry is already linked or does not exist.');
        return;
      }

      await db.update(users).set({ activeCircleId: circle.id }).where(eq(users.id, me.id));
      res.json({ circleId: circle.id, circleName: circle.name, memberId: linked[0].id });
      return;
    }

    // Check if already linked to this circle.
    const [existing] = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.circleId, circle.id), eq(members.userId, me.id)))
      .limit(1);
    if (existing || circle.ownerUserId === me.id) {
      await db.update(users).set({ activeCircleId: circle.id }).where(eq(users.id, me.id));
      res.json({ circleId: circle.id, circleName: circle.name, memberId: existing?.id ?? null });
      return;
    }

    const name = cleanText(body['name'], MAX_NAME_LENGTH) || me.displayName || 'Member';
    const tag = cleanText(body['tag'], MAX_TAG_LENGTH) || 'Family';
    const city = cleanText(body['city'], MAX_CITY_LENGTH) || 'Home';
    const tz = cleanText(body['tz'], 64) || 'Asia/Kolkata';
    if (!isValidTimeZone(tz)) {
      sendError(res, 400, 'Invalid IANA time zone.');
      return;
    }

    const newId = `mem-${crypto.randomBytes(8).toString('base64url')}`;
    await db.insert(members).values({
      id: newId,
      circleId: circle.id,
      userId: me.id,
      name,
      tag,
      city,
      tz,
      speaker: DEFAULT_SPEAKER,
      role: 'member',
    });

    await db.update(users).set({ activeCircleId: circle.id }).where(eq(users.id, me.id));
    res.status(201).json({ circleId: circle.id, circleName: circle.name, memberId: newId });
  } catch (err) {
    console.error('[invite] join failed:', err);
    sendError(res, 500, 'Could not join circle.');
  }
});

// GET /api/streaks — real Sunday streak computed strictly from caller's DB pulses.
apiRouter.get('/streaks', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      res.json(computeStreakFromDates([]));
      return;
    }

    const mine = await db
      .select({ createdAt: pulses.createdAt })
      .from(pulses)
      .where(and(eq(pulses.circleId, ctx.circle.id), eq(pulses.authorUserId, me.id)));

    res.json(computeStreakFromDates(mine.map((r) => new Date(r.createdAt))));
  } catch (err) {
    console.error('[streaks] query failed:', err);
    sendError(res, 500, 'Could not calculate Sunday streak.');
  }
});

// GET /api/pulses?highlights=1 — AGENTS.md ArchiveEntry[] contract scoped strictly to caller's circle & visibility.
apiRouter.get('/pulses', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      res.json([]);
      return;
    }

    const isHighlights = req.query['highlights'] === '1';
    const rawRows = await db
      .select()
      .from(pulses)
      .where(
        isHighlights
          ? and(
              eq(pulses.circleId, ctx.circle.id),
              or(eq(pulses.isHighlight, true), eq(pulses.authorUserId, me.id)),
            )
          : eq(pulses.circleId, ctx.circle.id),
      )
      .orderBy(desc(pulses.createdAt))
      .limit(100);

    const rows = rawRows.filter((p) => canViewPulse(p, me, ctx.myMember));

    const thisSunday = sundayOf(new Date()).getTime();
    if (isHighlights) {
      const archive = rows.map((p) => {
        const pulseSunday = sundayOf(new Date(p.createdAt)).getTime();
        const weeksAgo = Math.max(0, Math.round((thisSunday - pulseSunday) / (7 * DAY_MS)));
        return {
          id: p.id,
          from: p.fromMemberId || (p.authorUserId === me.id ? 'me' : 'family'),
          to: p.toMemberId || 'family',
          isMine: p.authorUserId === me.id,
          weeksAgo,
          createdAt: p.createdAt,
          duration: p.durationS,
          speaker: p.speaker,
          title: p.title || (p.mediaId ? 'Voice note' : 'Weekly pulse'),
          text: p.transcript || p.body || 'Voice note',
          transcript: p.transcript || null,
          sourceLanguage: p.sourceLanguage || null,
          spokenText: p.spokenText || p.body,
          hiddenFrom: parseHiddenFrom(p.hiddenFromMemberIds),
          revealAt: p.revealAt ? new Date(p.revealAt).toISOString() : null,
          audio: p.mediaId ? `/api/media/${encodeURIComponent(p.mediaId)}` : undefined,
        };
      });
      res.json(archive);
      return;
    }

    res.json(
      rows.map((p) => ({
        id: p.id,
        to: p.toMemberId || 'family',
        fromMemberId: p.fromMemberId,
        isMine: p.authorUserId === me.id,
        text: p.body,
        spokenText: p.spokenText,
        transcript: p.transcript,
        sourceLanguage: p.sourceLanguage || null,
        hiddenFrom: parseHiddenFrom(p.hiddenFromMemberIds),
        revealAt: p.revealAt ? new Date(p.revealAt).toISOString() : null,
        createdAt: p.createdAt,
        duration: p.durationS,
        audio: p.mediaId ? `/api/media/${encodeURIComponent(p.mediaId)}` : null,
        peaks: p.peaks ? (JSON.parse(p.peaks) as number[]) : null,
        speaker: p.speaker,
      })),
    );
  } catch (err) {
    console.error('[pulses] list failed:', err);
    sendError(res, 500, 'Could not load pulses.');
  }
});

// POST /api/pulses — save pulse (and optional voice note through swappable mediaStorage adapter).
apiRouter.post('/pulses', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      sendError(res, 400, 'Create or join a family circle before sending a pulse.');
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawId = cleanText(body['id'], 80);
    const id =
      rawId && /^[a-z0-9_-]{4,80}$/i.test(rawId)
        ? rawId
        : `p-${crypto.randomBytes(10).toString('base64url')}`;

    const toRaw = cleanText(body['to'], 80) || 'family';
    let toMemberId: string | null = null;
    if (toRaw !== 'family') {
      const [target] = await db
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.id, toRaw), eq(members.circleId, ctx.circle.id)))
        .limit(1);
      if (!target) {
        sendError(res, 400, 'Recipient is not in your circle.');
        return;
      }
      toMemberId = target.id;
    }

    const text = cleanText(body['text'], MAX_BODY_LENGTH);
    const spokenText = cleanText(body['spokenText'], MAX_SPOKEN_LENGTH) || text;
    const title = cleanText(body['title'], MAX_TITLE_LENGTH) || null;
    const rawDuration = Number(body['duration']);
    const durationS = Number.isFinite(rawDuration)
      ? Math.max(1, Math.min(MAX_DURATION_S, Math.round(rawDuration)))
      : 4;
    const rawSpeaker = cleanText(body['speaker'], 64) || DEFAULT_SPEAKER;
    if (!SPEAKER_PATTERN.test(rawSpeaker)) {
      sendError(res, 400, 'Invalid speaker identifier.');
      return;
    }

    let peaksJson: string | null = null;
    if (Array.isArray(body['peaks'])) {
      const safePeaks = body['peaks']
        .slice(0, 64)
        .map((n) => (typeof n === 'number' && Number.isFinite(n) ? Math.max(0.08, Math.min(1, n)) : 0.12));
      peaksJson = JSON.stringify(safePeaks);
    }

    let hiddenFromIds: string[] = [];
    if (Array.isArray(body['hiddenFrom']) && body['hiddenFrom'].length > 0) {
      const requested = [...new Set(
        body['hiddenFrom']
          .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x) => x.trim().slice(0, 80)),
      )];
      if (requested.length > 0) {
        const circleMemberRows = await db
          .select({ id: members.id })
          .from(members)
          .where(eq(members.circleId, ctx.circle.id));
        const validMemberIds = new Set(circleMemberRows.map((m) => m.id));
        const invalid = requested.find((mid) => !validMemberIds.has(mid));
        if (invalid) {
          sendError(res, 400, 'Hidden-from member is not in your circle.');
          return;
        }
        // Never hide a pulse from its own author.
        hiddenFromIds = requested.filter((mid) => mid !== ctx.myMember?.id);
      }
    }
    const hiddenFromJson = hiddenFromIds.length > 0 ? JSON.stringify(hiddenFromIds) : null;

    let revealAt: Date | null = null;
    if (typeof body['revealAt'] === 'string' && body['revealAt'].trim()) {
      const parsedReveal = new Date(body['revealAt'].trim());
      if (Number.isNaN(parsedReveal.getTime())) {
        sendError(res, 400, 'Invalid surprise reveal date.');
        return;
      }
      const nowMs = Date.now();
      if (parsedReveal.getTime() > nowMs + 366 * DAY_MS) {
        sendError(res, 400, 'Surprise reveal date must be within one year.');
        return;
      }
      if (parsedReveal.getTime() > nowMs) {
        revealAt = parsedReveal;
      }
    }

    const audioInput = typeof body['audio'] === 'string' ? body['audio'] : null;
    if (!text && !audioInput) {
      sendError(res, 400, 'Write a message or record a voice note.');
      return;
    }

    let mediaId: string | null = null;
    let transcript: string | null = null;
    let sourceLanguage: string | null = null;
    if (audioInput && audioInput.startsWith('data:')) {
      try {
        const stored = await mediaStorage.saveFromDataUrl({
          circleId: ctx.circle.id,
          ownerUserId: me.id,
          dataUrl: audioInput,
        });
        mediaId = stored.id;

        // Best-effort automatic transcription for approved users/circles only (never blocks saving).
        if (process.env['SARVAM_API_KEY']?.trim() && (await isUserAllowedForSarvam(req))) {
          try {
            const loaded = await mediaStorage.getById(stored.id, ctx.circle.id);
            if (loaded) {
              const stt = await transcribeAudioBuffer(loaded.buffer, loaded.mimeType, req.user!.uid);
              if (stt.transcript) transcript = stt.transcript;
              if (stt.languageCode && stt.languageCode !== 'unknown') {
                sourceLanguage = stt.languageCode;
              }
            }
          } catch {
            // Pulse still saves cleanly; member can tap Transcribe on the card later.
          }
        }
      } catch (err) {
        sendError(res, 400, err instanceof Error ? err.message : 'Invalid voice note audio.');
        return;
      }
    }

    const [created] = await db
      .insert(pulses)
      .values({
        id,
        circleId: ctx.circle.id,
        authorUserId: me.id,
        fromMemberId: ctx.myMember?.id ?? null,
        toMemberId,
        title,
        body: text,
        spokenText,
        transcript,
        sourceLanguage,
        mediaId,
        durationS,
        peaks: peaksJson,
        speaker: rawSpeaker,
        hiddenFromMemberIds: hiddenFromJson,
        revealAt,
        isHighlight: true,
      })
      .returning();

    res.status(201).json({
      id: created.id,
      to: created.toMemberId || 'family',
      text: created.body,
      spokenText: created.spokenText,
      transcript: created.transcript,
      sourceLanguage: created.sourceLanguage,
      hiddenFrom: parseHiddenFrom(created.hiddenFromMemberIds),
      revealAt: created.revealAt ? new Date(created.revealAt).toISOString() : null,
      createdAt: created.createdAt,
      duration: created.durationS,
      audio: created.mediaId ? `/api/media/${encodeURIComponent(created.mediaId)}` : null,
      peaks: created.peaks ? (JSON.parse(created.peaks) as number[]) : null,
      speaker: created.speaker,
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      sendError(res, 409, 'Pulse already exists.');
      return;
    }
    console.error('[pulses] save failed:', err);
    sendError(res, 500, 'Could not save pulse.');
  }
});

// DELETE /api/pulses/:id — strictly author-only inside caller's circle.
apiRouter.delete('/pulses/:id', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      sendError(res, 404, 'Pulse not found.');
      return;
    }

    const pulseId = cleanText(req.params['id'], 80);
    const [existing] = await db
      .select()
      .from(pulses)
      .where(and(eq(pulses.id, pulseId), eq(pulses.circleId, ctx.circle.id)))
      .limit(1);

    if (!existing) {
      sendError(res, 404, 'Pulse not found.');
      return;
    }
    if (existing.authorUserId !== me.id) {
      sendError(res, 403, 'You can delete only your own pulses.');
      return;
    }

    await db
      .delete(pulses)
      .where(
        and(
          eq(pulses.id, pulseId),
          eq(pulses.circleId, ctx.circle.id),
          eq(pulses.authorUserId, me.id),
        ),
      );

    if (existing.mediaId) {
      await mediaStorage.remove(existing.mediaId, ctx.circle.id);
    }

    res.status(204).end();
  } catch (err) {
    console.error('[pulses] delete failed:', err);
    sendError(res, 500, 'Could not delete pulse.');
  }
});

// Authenticated voice-note streaming strictly scoped to caller's circle & pulse visibility.
apiRouter.get('/media/:id', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      sendError(res, 404, 'Audio not found.');
      return;
    }

    const mediaId = cleanText(req.params['id'], 80);
    const [attached] = await db
      .select()
      .from(pulses)
      .where(and(eq(pulses.mediaId, mediaId), eq(pulses.circleId, ctx.circle.id)))
      .limit(1);
    if (attached && !canViewPulse(attached, me, ctx.myMember)) {
      sendError(res, 404, 'Audio not found.');
      return;
    }

    const stored = await mediaStorage.getById(mediaId, ctx.circle.id);
    if (!stored) {
      sendError(res, 404, 'Audio not found.');
      return;
    }

    res.setHeader('Content-Type', stored.mimeType);
    res.setHeader('Content-Length', String(stored.byteSize));
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(stored.buffer);
  } catch (err) {
    sendError(res, 500, err instanceof Error ? err.message : 'Could not load audio.');
  }
});

// POST /api/calls — logs call for a member inside caller's circle.
apiRouter.post('/calls', async (req: AuthRequest, res) => {
  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) {
      sendError(res, 400, 'Create or join a family circle first.');
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const memberId = cleanText(body['memberId'], 80);
    if (!memberId) {
      sendError(res, 400, 'memberId is required.');
      return;
    }

    const [target] = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.id, memberId), eq(members.circleId, ctx.circle.id)))
      .limit(1);
    if (!target) {
      sendError(res, 404, 'Member not found in your circle.');
      return;
    }

    const rawCalledAt = typeof body['calledAt'] === 'string' ? new Date(body['calledAt']) : new Date();
    const calledAt = Number.isNaN(rawCalledAt.getTime()) ? new Date() : rawCalledAt;

    await db.insert(calls).values({
      id: `call-${crypto.randomBytes(8).toString('base64url')}`,
      circleId: ctx.circle.id,
      callerUserId: me.id,
      memberId: target.id,
      calledAt,
    });

    res.status(204).end();
  } catch (err) {
    console.error('[calls] log failed:', err);
    sendError(res, 500, 'Could not record call.');
  }
});

// Shared Sarvam saaras:v4 speech-to-text handler for /api/transcribe and /api/stt.
const parseSttUpload = (req: AuthRequest, res: Response, next: () => void) => {
  if (req.is('multipart/form-data')) {
    uploadAudio.single('file')(req, res, (err: unknown) => {
      if (err) {
        sendError(res, 400, 'Voice note upload must be a single audio file under 1 MB.');
        return;
      }
      next();
    });
    return;
  }
  next();
};

const handleSttRoute = async (req: AuthRequest, res: Response) => {
  if (!checkRateLimit(req, res)) return;
  if (!(await requireSarvamAccess(req, res))) return;

  try {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawMode =
      typeof body['mode'] === 'string' && body['mode'].trim()
        ? body['mode'].trim().toLowerCase()
        : 'transcribe';
    const mode = ALLOWED_STT_MODES.has(rawMode) ? rawMode : 'transcribe';

    // Case 1: Multipart uploaded file (matches Sarvam REST multipart flow).
    if (req.file) {
      const result = await transcribeAudioBuffer(req.file.buffer, req.file.mimetype, req.user!.uid, mode);
      res.setHeader('X-STT-Cache', 'MISS');
      res.json({
        transcript: result.transcript,
        language_code: result.languageCode,
        mode: result.mode,
        cached: false,
      });
      return;
    }

    const pulseId = cleanText(body['pulseId'], 80);

    // Case 2: Transcribe an existing stored pulse and cache result in PostgreSQL (only default mode).
    if (pulseId) {
      if (!ctx.circle) {
        sendError(res, 404, 'Pulse not found.');
        return;
      }
      const [pulse] = await db
        .select()
        .from(pulses)
        .where(and(eq(pulses.id, pulseId), eq(pulses.circleId, ctx.circle.id)))
        .limit(1);
      if (!pulse || !canViewPulse(pulse, me, ctx.myMember)) {
        sendError(res, 404, 'Pulse not found.');
        return;
      }
      if (mode === 'transcribe' && pulse.transcript) {
        res.setHeader('X-STT-Cache', 'HIT');
        res.json({
          transcript: pulse.transcript,
          language_code: pulse.sourceLanguage || 'unknown',
          mode,
          cached: true,
        });
        return;
      }
      if (!pulse.mediaId) {
        sendError(res, 400, 'This pulse does not have a voice recording.');
        return;
      }
      const stored = await mediaStorage.getById(pulse.mediaId, ctx.circle.id);
      if (!stored) {
        sendError(res, 404, 'Voice recording not found.');
        return;
      }

      const result = await transcribeAudioBuffer(stored.buffer, stored.mimeType, req.user!.uid, mode);
      if (mode === 'transcribe') {
        const savedLang = result.languageCode !== 'unknown' ? result.languageCode : null;
        await db
          .update(pulses)
          .set({
            transcript: result.transcript || null,
            sourceLanguage: savedLang,
          })
          .where(and(eq(pulses.id, pulse.id), eq(pulses.circleId, ctx.circle.id)));
      }

      res.setHeader('X-STT-Cache', 'MISS');
      res.json({
        transcript: result.transcript,
        language_code: result.languageCode,
        mode: result.mode,
        cached: false,
      });
      return;
    }

    // Case 3: JSON base64 data URL (e.g. composer preview).
    const audioDataUrl = typeof body['audio'] === 'string' ? body['audio'] : '';
    const match = /^data:([^;,]+)(?:;[^,]*)?;base64,([A-Za-z0-9+/=\s]+)$/.exec(audioDataUrl);
    if (!match) {
      sendError(res, 400, 'Provide a multipart audio file, pulseId, or base64 audio data URL.');
      return;
    }
    const mimeType = match[1].trim().toLowerCase();
    const buffer = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
    const result = await transcribeAudioBuffer(buffer, mimeType, req.user!.uid, mode);
    res.setHeader('X-STT-Cache', 'MISS');
    res.json({
      transcript: result.transcript,
      language_code: result.languageCode,
      mode: result.mode,
      cached: false,
    });
  } catch (err) {
    const status =
      err && typeof err === 'object' && 'status' in err && typeof err.status === 'number'
        ? err.status
        : 400;
    sendError(res, status, err instanceof Error ? err.message : 'Transcription failed.');
  }
};

apiRouter.post('/transcribe', parseSttUpload, handleSttRoute);
apiRouter.post('/stt', parseSttUpload, handleSttRoute);

// POST /api/recap — stitched ~45s Sunday family radio recap scoped to authorized circle pulses.
apiRouter.post('/recap', async (req: AuthRequest, res) => {
  await handleRecapRequest(req, res, async () => {
    const me = await getOrCreateUser(req);
    const ctx = await getActiveCircleContext(me);
    if (!ctx.circle) return [];

    const memberRows = await db
      .select({ id: members.id, name: members.name, tag: members.tag })
      .from(members)
      .where(eq(members.circleId, ctx.circle.id));
    const memberNames = new Map(memberRows.map((m) => [m.id, `${m.name} (${m.tag})`]));

    const rawRows = await db
      .select()
      .from(pulses)
      .where(eq(pulses.circleId, ctx.circle.id))
      .orderBy(desc(pulses.createdAt))
      .limit(20);

    return rawRows
      .filter((p) => canViewPulse(p, me, ctx.myMember))
      .map((p) => ({
        from: (p.fromMemberId && memberNames.get(p.fromMemberId)) || (p.authorUserId === me.id ? 'You' : 'Family'),
        text: p.transcript || p.body || '',
      }))
      .filter((entry) => entry.text.trim().length > 0);
  });
});
