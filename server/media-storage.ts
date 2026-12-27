import crypto from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '../src/db/index.ts';
import { mediaObjects } from '../src/db/schema.ts';

// Hard byte cap per 30s voice note (~120 KB at 32 kbps; 1 MB allows comfortable headroom).
export const MAX_AUDIO_BYTES = 1_048_576;

const ALLOWED_AUDIO_MIME_TYPES = new Set([
  'audio/webm',
  'audio/mp4',
  'audio/x-m4a',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/aac',
]);

export interface StoredMediaRecord {
  id: string;
  mimeType: string;
  byteSize: number;
  buffer: Buffer;
}

export interface MediaStorageAdapter {
  saveFromDataUrl(params: {
    circleId: string;
    ownerUserId: number;
    dataUrl: string;
  }): Promise<{ id: string; mimeType: string; byteSize: number }>;
  getById(id: string, circleId: string): Promise<StoredMediaRecord | null>;
  remove(id: string, circleId: string): Promise<void>;
}

function parseAudioDataUrl(dataUrl: string): { mimeType: string; base64: string; byteSize: number } {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
    throw new Error('Invalid audio format.');
  }
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) {
    throw new Error('Invalid audio data URL.');
  }
  const header = dataUrl.slice(5, commaIdx);
  if (!header.endsWith(';base64')) {
    throw new Error('Audio data URL must be base64 encoded.');
  }
  const rawMime = header.slice(0, -';base64'.length).split(';')[0].trim().toLowerCase();
  if (!ALLOWED_AUDIO_MIME_TYPES.has(rawMime)) {
    throw new Error('Unsupported audio MIME type.');
  }
  const base64 = dataUrl.slice(commaIdx + 1).replace(/\s+/g, '');
  if (!base64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) {
    throw new Error('Invalid base64 audio payload.');
  }
  const byteSize = Buffer.byteLength(base64, 'base64');
  if (byteSize <= 0) {
    throw new Error('Audio payload is empty.');
  }
  if (byteSize > MAX_AUDIO_BYTES) {
    throw new Error(`Voice note exceeds the ${Math.round(MAX_AUDIO_BYTES / 1024)} KB size limit.`);
  }
  return { mimeType: rawMime, base64, byteSize };
}

/**
 * PostgreSQL-backed media storage adapter.
 * Keeping this interface isolated allows swapping to Cloud Storage later
 * without changing route handlers or database callers.
 */
export const mediaStorage: MediaStorageAdapter = {
  async saveFromDataUrl({ circleId, ownerUserId, dataUrl }) {
    const parsed = parseAudioDataUrl(dataUrl);
    const id = `m-${crypto.randomBytes(12).toString('base64url')}`;
    try {
      await db.insert(mediaObjects).values({
        id,
        circleId,
        ownerUserId,
        mimeType: parsed.mimeType,
        byteSize: parsed.byteSize,
        audioData: parsed.base64,
      });
      return { id, mimeType: parsed.mimeType, byteSize: parsed.byteSize };
    } catch (error) {
      console.error('[media] failed to save audio object:', error);
      throw new Error('Failed to store voice note.', { cause: error });
    }
  },

  async getById(id, circleId) {
    try {
      const [row] = await db
        .select({
          id: mediaObjects.id,
          mimeType: mediaObjects.mimeType,
          byteSize: mediaObjects.byteSize,
          audioData: mediaObjects.audioData,
        })
        .from(mediaObjects)
        .where(and(eq(mediaObjects.id, id), eq(mediaObjects.circleId, circleId)))
        .limit(1);
      if (!row) return null;
      return {
        id: row.id,
        mimeType: row.mimeType,
        byteSize: row.byteSize,
        buffer: Buffer.from(row.audioData, 'base64'),
      };
    } catch (error) {
      console.error('[media] failed to read audio object:', error);
      throw new Error('Failed to load voice note.', { cause: error });
    }
  },

  async remove(id, circleId) {
    try {
      await db
        .delete(mediaObjects)
        .where(and(eq(mediaObjects.id, id), eq(mediaObjects.circleId, circleId)));
    } catch (error) {
      console.error('[media] failed to delete audio object:', error);
    }
  },
};
