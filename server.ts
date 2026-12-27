import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { requireAuth, type AuthRequest } from './src/middleware/auth.ts';
import { apiRouter } from './server/api.ts';
import {
  getSarvamDailyStatus,
  handleTranslateRequest,
  handleTtsRequest,
  handleVoicesRequest,
} from './server/sarvam.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env['PORT'] || 3000);
const isProduction = process.env['NODE_ENV'] === 'production';

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

// 2 MB accommodates base64-encoded 30s WebM/MP4 voice notes capped at 1 MB raw in mediaStorage.
app.use(express.json({ limit: '2mb' }));

// Minimal health endpoint (never exposes secrets, messages, or phone numbers).
app.get('/api/health', async (_req, res) => {
  const tts = await getSarvamDailyStatus();
  res.json({
    ok: true,
    stage: 4,
    ttsConfigured: tts.configured,
    dailyLimit: tts.dailyLimit,
    dailyUsed: tts.dailyUsed,
    userDailyLimit: tts.userDailyLimit,
    allowlistConfigured: tts.allowlistConfigured,
  });
});

// Stage 2+: Every API route including Sarvam voice/STT/translate requires verified Firebase Google Sign-in.
app.get('/api/tts/voices', requireAuth, (req: AuthRequest, res) => {
  void handleVoicesRequest(req, res);
});

app.post('/api/tts', requireAuth, (req: AuthRequest, res) => {
  void handleTtsRequest(req, res);
});

app.post('/api/translate', requireAuth, (req: AuthRequest, res) => {
  void handleTranslateRequest(req, res);
});

app.use('/api', requireAuth, apiRouter);

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

// Serve the single-file Famday-pulse HTML and bundled Firebase auth helper.
const prodHtmlPath = path.resolve(__dirname, 'dist', 'index.html');
const devHtmlPath = path.resolve(__dirname, 'index.html');
const htmlPath = isProduction && fs.existsSync(prodHtmlPath) ? prodHtmlPath : devHtmlPath;

app.get('/firebase-auth.js', (_req, res) => {
  const prodBundle = path.resolve(__dirname, 'dist', 'firebase-auth.js');
  const devBundle = path.resolve(__dirname, 'public', 'firebase-auth.js');
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(isProduction && fs.existsSync(prodBundle) ? prodBundle : devBundle);
});

app.get('/favicon.ico', (_req, res) => {
  res.status(204).end();
});

app.get('/', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(htmlPath);
});

if (isProduction) {
  app.use(express.static(path.resolve(__dirname, 'dist')));
} else {
  app.use('/assets', express.static(path.resolve(__dirname, 'public', 'assets')));
}

app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(htmlPath);
});

app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err && typeof err === 'object' && 'type' in err && err.type === 'entity.parse.failed') {
    res.status(400).json({ error: 'Invalid JSON request body.' });
    return;
  }
  if (err && typeof err === 'object' && 'status' in err && err.status === 413) {
    res.status(413).json({ error: 'Request payload is too large.' });
    return;
  }
  console.error('[server] unhandled error');
  res.status(500).json({ error: 'Internal server error.' });
});

const server = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Famday-pulse server listening on http://0.0.0.0:${PORT} (stage 4)`);
});

function shutdown(signal: string) {
  console.log(`[server] received ${signal}, shutting down cleanly`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
