// ─────────────────────────────────────────────────────────────────────────────
// Signed, short-lived tokens for the Plivo audio stream WebSocket.
//
// The stream URL we hand to Plivo carries `?token=<expiry>.<signature>`; the
// WebSocket gateway refuses any connection without a valid, unexpired token for
// that exact call session, so nobody else can open a call's audio stream.
// ─────────────────────────────────────────────────────────────────────────────

import crypto from 'node:crypto';

const DEFAULT_TTL_SECONDS = 15 * 60;

function getSecret(): string {
  const secret = process.env['STREAM_TOKEN_SECRET'] || process.env['JWT_SECRET'];
  if (!secret) {
    throw new Error('STREAM_TOKEN_SECRET or JWT_SECRET must be set to sign voice stream URLs');
  }
  return secret;
}

function sign(sessionId: string, expiresAt: number): string {
  return crypto
    .createHmac('sha256', getSecret())
    .update(`plivo-stream:${sessionId}:${expiresAt}`)
    .digest('base64url');
}

export function createStreamToken(sessionId: string, ttlSeconds = DEFAULT_TTL_SECONDS, now = Date.now()): string {
  const expiresAt = Math.floor(now / 1000) + ttlSeconds;
  return `${expiresAt}.${sign(sessionId, expiresAt)}`;
}

export function verifyStreamToken(sessionId: string, token: string | null | undefined, now = Date.now()): boolean {
  if (!sessionId || !token) return false;
  const [expRaw, signature] = token.split('.');
  const expiresAt = Number(expRaw);
  if (!Number.isInteger(expiresAt) || !signature) return false;
  if (expiresAt < Math.floor(now / 1000)) return false;

  const expected = Buffer.from(sign(sessionId, expiresAt));
  const given = Buffer.from(signature);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
