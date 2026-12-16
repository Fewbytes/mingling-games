// Rotating personal QR tokens and 4–6 digit codes. One source for the Worker
// (src/room.js imports it) and the phone (served as /rotate.js). WebCrypto
// only, so it runs in Workers, browsers and Node alike.
//
// The secret is the player's bearer token: the phone computes its own QR and
// code locally, the server recomputes them, and nobody else can forge them.
// A photo of someone's QR or code stops working within a minute or two.

export const QR_PERIOD_MS = 30_000;
export const CODE_PERIOD_MS = 60_000;

const enc = new TextEncoder();
const keys = new Map(); // secret -> Promise<CryptoKey>

function hmacKey(secret) {
  let k = keys.get(secret);
  if (!k) {
    k = crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    keys.set(secret, k);
    if (keys.size > 5000) keys.delete(keys.keys().next().value);
  }
  return k;
}

async function hmac(secret, msg) {
  return new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(secret), enc.encode(msg)));
}

function base64url(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export const windowOf = (nowMs, periodMs) => Math.floor(nowMs / periodMs);

// 8 base64url chars (48 bits) of HMAC(secret, "qr|<id>|<window>").
export async function qrToken(secret, playerId, window) {
  return base64url((await hmac(secret, `qr|${playerId}|${window}`)).subarray(0, 6));
}

// Code length grows with the event so a typed code stays unambiguous. The
// server accepts the current and previous window, so with N players a code
// collides with someone else's with probability ~2N / 9·10^(d-1):
//   4 digits <60 players (<1.3%), 5 digits <600 (<1.3%), 6 digits beyond
//   (~0.7% at 3000).
export const CODE_DIGITS_MIN = 4;
export const CODE_DIGITS_MAX = 6;
export const codeDigits = (playerCount) => (playerCount >= 600 ? 6 : playerCount >= 60 ? 5 : 4);

// 10^(d-1) .. 10^d - 1 (e.g. "1000".."9999") from HMAC(secret, "code|<id>|<window>").
// Same HMAC for every length, so only the reduction differs.
export async function rotatingCode(secret, playerId, window, digits = 4) {
  const d = Math.min(CODE_DIGITS_MAX, Math.max(CODE_DIGITS_MIN, digits | 0));
  const h = await hmac(secret, `code|${playerId}|${window}`);
  const n = ((h[0] << 24) | (h[1] << 16) | (h[2] << 8) | h[3]) >>> 0;
  const lo = 10 ** (d - 1);
  return String(lo + (n % (9 * lo)));
}

// Windows a scan at nowMs may come from: the current one and, as grace for
// scan latency and clock skew, the previous one.
export const graceWindows = (nowMs, periodMs) => {
  const w = windowOf(nowMs, periodMs);
  return [w, w - 1];
};

export async function verifyQr(secret, playerId, token, nowMs) {
  for (const w of graceWindows(nowMs, QR_PERIOD_MS)) {
    if ((await qrToken(secret, playerId, w)) === token) return true;
  }
  return false;
}

// Grace for a QR opened from the phone's camera app by someone who then had
// to join first: any window since `sinceMs` (the scanner's join time minus a
// few minutes) is accepted. Callers apply this only to freshly joined players.
export async function verifyQrSince(secret, playerId, token, sinceMs, nowMs) {
  const from = windowOf(sinceMs, QR_PERIOD_MS);
  for (let w = windowOf(nowMs, QR_PERIOD_MS); w >= from; w--) {
    if ((await qrToken(secret, playerId, w)) === token) return true;
  }
  return false;
}

// Checks the code against codes of its own length.
export async function verifyCode(secret, playerId, code, nowMs) {
  for (const w of graceWindows(nowMs, CODE_PERIOD_MS)) {
    if ((await rotatingCode(secret, playerId, w, code.length)) === code) return true;
  }
  return false;
}

// Personal QR target: "<playerId>.<qrToken>".
export const QR_TARGET_RE = /^([\w-]{4,16})\.([\w-]{8})$/;
export const qrTarget = async (secret, playerId, nowMs) =>
  `${playerId}.${await qrToken(secret, playerId, windowOf(nowMs, QR_PERIOD_MS))}`;
