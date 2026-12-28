import {
  boolean,
  integer,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  preferredLanguage: text('preferred_language').notNull().default('en-IN'),
  activeCircleId: text('active_circle_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const circles = pgTable('circles', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  ownerUserId: integer('owner_user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  inviteCode: text('invite_code').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const members = pgTable('members', {
  id: text('id').primaryKey(),
  circleId: text('circle_id')
    .references(() => circles.id, { onDelete: 'cascade' })
    .notNull(),
  userId: integer('user_id').references(() => users.id, { onDelete: 'set null' }),
  name: text('name').notNull(),
  tag: text('tag').notNull(),
  city: text('city').notNull(),
  tz: text('tz').notNull(),
  phone: text('phone'),
  birthday: text('birthday'),
  speaker: text('speaker').notNull().default('shubh_enhi_companion'),
  role: text('role').notNull().default('member'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

// Swappable PostgreSQL media storage table (isolated behind server/media-storage.ts).
export const mediaObjects = pgTable('media_objects', {
  id: text('id').primaryKey(),
  circleId: text('circle_id')
    .references(() => circles.id, { onDelete: 'cascade' })
    .notNull(),
  ownerUserId: integer('owner_user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  mimeType: text('mime_type').notNull(),
  byteSize: integer('byte_size').notNull(),
  audioData: text('audio_data').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const pulses = pgTable('pulses', {
  id: text('id').primaryKey(),
  circleId: text('circle_id')
    .references(() => circles.id, { onDelete: 'cascade' })
    .notNull(),
  authorUserId: integer('author_user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  fromMemberId: text('from_member_id').references(() => members.id, { onDelete: 'set null' }),
  toMemberId: text('to_member_id').references(() => members.id, { onDelete: 'set null' }),
  title: text('title'),
  body: text('body').notNull().default(''),
  spokenText: text('spoken_text').notNull().default(''),
  transcript: text('transcript'),
  sourceLanguage: text('source_language'),
  mediaId: text('media_id').references(() => mediaObjects.id, { onDelete: 'set null' }),
  durationS: integer('duration_s').notNull().default(4),
  peaks: text('peaks'),
  speaker: text('speaker').notNull().default('shubh_enhi_companion'),
  hiddenFromMemberIds: text('hidden_from_member_ids'),
  revealAt: timestamp('reveal_at', { withTimezone: true }),
  isHighlight: boolean('is_highlight').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const calls = pgTable('calls', {
  id: text('id').primaryKey(),
  circleId: text('circle_id')
    .references(() => circles.id, { onDelete: 'cascade' })
    .notNull(),
  callerUserId: integer('caller_user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  memberId: text('member_id')
    .references(() => members.id, { onDelete: 'cascade' })
    .notNull(),
  calledAt: timestamp('called_at', { withTimezone: true }).defaultNow().notNull(),
});

export const ttsCache = pgTable('tts_cache', {
  cacheKey: text('cache_key').primaryKey(),
  audioBase64: text('audio_base64').notNull(),
  mimeType: text('mime_type').notNull().default('audio/wav'),
  byteSize: integer('byte_size').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  lastAccessedAt: timestamp('last_accessed_at', { withTimezone: true }).defaultNow().notNull(),
});

export const translationCache = pgTable('translation_cache', {
  cacheKey: text('cache_key').primaryKey(),
  translatedText: text('translated_text').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const sarvamUsage = pgTable(
  'sarvam_usage',
  {
    usageDate: text('usage_date').notNull(),
    endpointType: text('endpoint_type').notNull(),
    callCount: integer('call_count').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.usageDate, table.endpointType] })],
);

export const sarvamUserUsage = pgTable(
  'sarvam_user_usage',
  {
    usageDate: text('usage_date').notNull(),
    userUid: text('user_uid').notNull(),
    endpointType: text('endpoint_type').notNull(),
    callCount: integer('call_count').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.usageDate, table.userUid, table.endpointType] })],
);
