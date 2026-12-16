import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  QR_PERIOD_MS, CODE_PERIOD_MS, QR_TARGET_RE, windowOf, qrToken, rotatingCode, verifyQr, verifyCode, qrTarget,
  codeDigits,
} from '../public/rotate.js';

const SECRET = 'tok_abcdefghijklmnopqrstuvwx';
const ID = 'Ab3_x-Z';

test('windowOf: floor division with exact boundaries', () => {
  assert.equal(windowOf(0, QR_PERIOD_MS), 0);
  assert.equal(windowOf(QR_PERIOD_MS - 1, QR_PERIOD_MS), 0);
  assert.equal(windowOf(QR_PERIOD_MS, QR_PERIOD_MS), 1);
  assert.equal(windowOf(10 * CODE_PERIOD_MS + 5, CODE_PERIOD_MS), 10);
});

test('qrToken: deterministic 8-char base64url, changes per window, player and secret', async () => {
  const a = await qrToken(SECRET, ID, 100);
  assert.match(a, /^[\w-]{8}$/);
  assert.equal(await qrToken(SECRET, ID, 100), a);
  assert.notEqual(await qrToken(SECRET, ID, 101), a);
  assert.notEqual(await qrToken(SECRET, 'other1', 100), a);
  assert.notEqual(await qrToken('another-secret', ID, 100), a);
});

test('rotatingCode: 4 digits in 1000..9999, deterministic, varies', async () => {
  const seen = new Set();
  for (let w = 0; w < 300; w++) {
    const c = await rotatingCode(SECRET, ID, w);
    assert.match(c, /^[1-9]\d{3}$/);
    assert.equal(await rotatingCode(SECRET, ID, w), c);
    seen.add(c);
  }
  assert.ok(seen.size > 250, `codes should spread out, got ${seen.size} distinct`);
  // Different players (different secrets) get different codes in the same window.
  const codes = new Set();
  for (let i = 0; i < 20; i++) codes.add(await rotatingCode(`secret${i}`, `id${i}`, 7));
  assert.ok(codes.size >= 18);
  // QR and code derivations are domain-separated.
  assert.notEqual(await rotatingCode(SECRET, ID, 5), await rotatingCode(SECRET, ID, 6));
});

test('rotatingCode: 5 and 6 digits stay in range, deterministic, default is 4', async () => {
  for (const [d, re, lo, hi] of [[4, /^[1-9]\d{3}$/, 1000, 9999], [5, /^[1-9]\d{4}$/, 10000, 99999], [6, /^[1-9]\d{5}$/, 100000, 999999]]) {
    const seen = new Set();
    for (let w = 0; w < 200; w++) {
      const c = await rotatingCode(SECRET, ID, w, d);
      assert.match(c, re);
      assert.ok(Number(c) >= lo && Number(c) <= hi);
      assert.equal(await rotatingCode(SECRET, ID, w, d), c);
      seen.add(c);
    }
    assert.ok(seen.size > 190, `${d}-digit codes should spread out, got ${seen.size}`);
  }
  assert.equal(await rotatingCode(SECRET, ID, 42), await rotatingCode(SECRET, ID, 42, 4));
  // Out-of-range lengths are clamped to 4..6.
  assert.match(await rotatingCode(SECRET, ID, 42, 2), /^\d{4}$/);
  assert.match(await rotatingCode(SECRET, ID, 42, 9), /^\d{6}$/);
});

test('codeDigits: 4 below 60 players, 5 from 60, 6 from 600', () => {
  assert.equal(codeDigits(0), 4);
  assert.equal(codeDigits(59), 4);
  assert.equal(codeDigits(60), 5);
  assert.equal(codeDigits(599), 5);
  assert.equal(codeDigits(600), 6);
  assert.equal(codeDigits(5000), 6);
  // Ambiguity (current + previous window) stays around 1-2% at each threshold.
  for (const n of [59, 599, 1500]) {
    const d = codeDigits(n);
    assert.ok((2 * n) / (9 * 10 ** (d - 1)) <= 0.015, `n=${n}`);
  }
});

test('verifyCode: matches codes of the typed length', async () => {
  const t = 700 * CODE_PERIOD_MS + 5;
  const w = windowOf(t, CODE_PERIOD_MS);
  for (const d of [4, 5, 6]) assert.ok(await verifyCode(SECRET, ID, await rotatingCode(SECRET, ID, w, d), t));
});

test('verifyQr: current and previous window only', async () => {
  const t = 1_000 * QR_PERIOD_MS + 12_345;
  const w = windowOf(t, QR_PERIOD_MS);
  assert.ok(await verifyQr(SECRET, ID, await qrToken(SECRET, ID, w), t));
  assert.ok(await verifyQr(SECRET, ID, await qrToken(SECRET, ID, w - 1), t));
  assert.ok(!(await verifyQr(SECRET, ID, await qrToken(SECRET, ID, w - 2), t)));
  assert.ok(!(await verifyQr(SECRET, ID, await qrToken(SECRET, ID, w + 1), t)));
  assert.ok(!(await verifyQr('wrong', ID, await qrToken(SECRET, ID, w), t)));
  assert.ok(!(await verifyQr(SECRET, 'other1', await qrToken(SECRET, ID, w), t)));
  // A token shown just before a boundary is still good just after it, but not a full period later.
  const shown = w * QR_PERIOD_MS + QR_PERIOD_MS - 1;
  const tok = await qrToken(SECRET, ID, windowOf(shown, QR_PERIOD_MS));
  assert.ok(await verifyQr(SECRET, ID, tok, shown + 2));
  assert.ok(!(await verifyQr(SECRET, ID, tok, shown + 1 + QR_PERIOD_MS)));
});

test('verifyCode: current and previous 60 s window', async () => {
  const t = 500 * CODE_PERIOD_MS + 100;
  const w = windowOf(t, CODE_PERIOD_MS);
  assert.ok(await verifyCode(SECRET, ID, await rotatingCode(SECRET, ID, w), t));
  assert.ok(await verifyCode(SECRET, ID, await rotatingCode(SECRET, ID, w - 1), t));
  const old = await rotatingCode(SECRET, ID, w - 2);
  if (old !== (await rotatingCode(SECRET, ID, w)) && old !== (await rotatingCode(SECRET, ID, w - 1))) {
    assert.ok(!(await verifyCode(SECRET, ID, old, t)));
  }
});

test('qrTarget: "<id>.<token>" matching QR_TARGET_RE and verifiable', async () => {
  const t = Date.now();
  const target = await qrTarget(SECRET, ID, t);
  const m = target.match(QR_TARGET_RE);
  assert.ok(m);
  assert.equal(m[1], ID);
  assert.ok(await verifyQr(SECRET, ID, m[2], t));
  assert.equal('1234'.match(QR_TARGET_RE), null);
  assert.equal(ID.match(QR_TARGET_RE), null);
});

test('verifyQrSince: accepts older windows back to sinceMs only', async () => {
  const { qrToken, verifyQrSince, windowOf, QR_PERIOD_MS } = await import('../public/rotate.js');
  const now = 1_800_000_000_000;
  const old = await qrToken('sec', 'pid', windowOf(now - 4 * 60_000, QR_PERIOD_MS));
  assert.equal(await verifyQrSince('sec', 'pid', old, now - 5 * 60_000, now), true);
  assert.equal(await verifyQrSince('sec', 'pid', old, now - 2 * 60_000, now), false);
  assert.equal(await verifyQrSince('other', 'pid', old, now - 5 * 60_000, now), false);
});
