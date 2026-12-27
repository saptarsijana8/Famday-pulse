# Famday-pulse

Famday-pulse is a weekly 30-second voice check-in app for family and friends. The front end stays a single vanilla HTML/CSS/JS file (`index.html`) served by a Node.js + Express backend (`server.ts`) backed by PostgreSQL (Cloud SQL), Firebase Google Sign-in, and Sarvam AI (TTS, STT, and translation).

## Requirements

- **Node.js `>= 22.18`** (uses native TypeScript execution in production via `node server.ts`).
- **PostgreSQL / Cloud SQL** database.
- **Firebase project** with Google Sign-in enabled (`firebase-applet-config.json`).
- **Sarvam AI API key** (`SARVAM_API_KEY`, server-only).

## Quick start (local or self-hosted)

1. Install dependencies:
   ```bash
   npm ci
   ```
   *(Use `npm install` if you do not have a `package-lock.json` yet.)*

2. Configure environment variables:
   Copy `.env.example` to `.env` (or set them in your host's Secrets manager) and fill in:
   - `SQL_HOST`, `SQL_DB_NAME`, `SQL_USER`, `SQL_PASSWORD` (and optional `SQL_PORT`, `SQL_SSL`)
   - `SQL_ADMIN_USER`, `SQL_ADMIN_PASSWORD` (for running migrations)
   - `APP_URL` (public HTTPS URL used to build family invite links)
   - `SARVAM_API_KEY`
   - `SARVAM_ALLOWED_EMAILS` and/or `SARVAM_ALLOWED_CIRCLE_IDS`
   - `SARVAM_DAILY_LIMIT` and `SARVAM_USER_DAILY_LIMIT`

3. Run database migrations (creates all 10 tables in `public`):
   ```bash
   npm run db:migrate
   ```
   To generate a new SQL migration after editing `src/db/schema.ts`:
   ```bash
   npm run db:generate
   ```

4. Build the auth bundle and front end:
   ```bash
   npm run build
   ```

5. Start the production server:
   ```bash
   NODE_ENV=production npm start
   ```

## Database schema & migrations

Migrations live in `drizzle/` (`drizzle/0000_initial_schema.sql` plus `drizzle/meta/`). Running `npm run db:migrate` executes `src/db/migrate.ts` and creates all tables idempotently:

- `users`, `circles`, `members`, `pulses`, `calls`
- `media_objects` (isolated voice-note storage behind `server/media-storage.ts`, capped at 1 MB per note)
- `tts_cache` (persistent WAV cache, bounded LRU retention)
- `translation_cache` (persistent translation cache)
- `sarvam_usage` (global UTC daily call counter)
- `sarvam_user_usage` (per-user UTC daily call counter)

## Sarvam AI access control & limits

All Sarvam endpoints (`GET /api/tts/voices`, `POST /api/tts`, `POST /api/transcribe`, `POST /api/translate`) and automatic voice-note transcription require:

1. A valid Firebase Google Sign-in ID token (`Authorization: Bearer <idToken>`).
2. **Allowlist approval (fail-closed):** the caller must have either a verified email in `SARVAM_ALLOWED_EMAILS` or belong to (own / be linked to) a circle in `SARVAM_ALLOWED_CIRCLE_IDS`. If both lists are empty, all Sarvam routes return `403`.
3. **Rate & daily limits:**
   - Burst limit: 20 requests per minute per user.
   - Global daily cap: `SARVAM_DAILY_LIMIT` (default `200` outbound calls per UTC day).
   - Per-user daily cap: `SARVAM_USER_DAILY_LIMIT` (default `20` outbound calls per UTC day).
   - Cached speech, cached translations, and saved transcripts are served from PostgreSQL without consuming Sarvam quota.

## Deploying to Cloud Run / AI Studio

1. **Secrets & environment variables:** Add all required variables from `.env.example` in your hosting Secrets/Environment configuration. Keep `SARVAM_API_KEY` and `SQL_*` strictly server-side.
   - Set `SARVAM_ALLOWED_EMAILS` to the comma-separated Google emails you approve (for example, your own email first), and/or set `SARVAM_ALLOWED_CIRCLE_IDS` after creating your real circle.
2. **Database:** Provision Cloud SQL for PostgreSQL and run `npm run db:migrate` against it before serving traffic.
3. **Build & start commands:**
   - Build: `npm run build`
   - Start: `npm start` (runs `node server.ts` on `0.0.0.0:${PORT}`)
4. **Firebase Auth domains:** Add your deployed HTTPS domain to **Firebase Console → Authentication → Settings → Authorized domains** so Google Sign-in popups work.
5. **Post-deploy check:**
   - `GET /api/health` returns `{ ok: true, stage: 4, ttsConfigured, dailyLimit, dailyUsed, userDailyLimit, allowlistConfigured }`.
   - Confirm unauthenticated requests to `/api/me`, `/api/circle/members`, `/api/pulses`, `/api/streaks`, `/api/media/:id`, `/api/tts`, `/api/tts/voices`, `/api/transcribe`, and `/api/translate` return `401`.
   - Click-test with two signed-in Google accounts: create an empty circle, add/invite/link a member, record a voice note, verify transcription and translation across preferred languages (including fallback handling for Malayalam/Odia if no dedicated voice exists), and confirm private 1-to-1 pulses cannot be viewed by other members.
