import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { signPayload, readKey, evaluateLicense, daysBetween } from '../server/license.js';
import { buildPayload } from '../tools/license-generator/generate.js';

const pair = crypto.generateKeyPairSync('ed25519');
const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' });
const otherPair = crypto.generateKeyPairSync('ed25519');
const otherPrivatePem = otherPair.privateKey.export({ type: 'pkcs8', format: 'pem' });

const key = (expires) => signPayload({ v: 1, shop: 'Test Shop', issued: '2026-12-12', expires }, privatePem);

test('daysBetween counts whole days', () => {
  assert.equal(daysBetween('2026-12-12', '2026-12-17'), 5);
  assert.equal(daysBetween('2026-12-17', '2026-12-12'), -5);
  assert.equal(daysBetween('2026-02-28', '2026-03-01'), 1);
});

test('a genuine key is read back correctly', () => {
  const p = readKey(key('2026-12-17'), publicPem);
  assert.equal(p.shop, 'Test Shop');
  assert.equal(p.expires, '2026-12-17');
});

test('a key signed by someone else is rejected', () => {
  const fake = signPayload({ v: 1, shop: 'X', issued: '2026-12-12', expires: null }, otherPrivatePem);
  assert.throws(() => readKey(fake, publicPem), /not valid/);
});

test('a changed expiry date breaks the signature', () => {
  const genuine = key('2026-12-17');
  const [prefix, body, sig] = genuine.split('.');
  const forged = JSON.parse(Buffer.from(body, 'base64url').toString());
  forged.expires = '2076-12-12';
  const newBody = Buffer.from(JSON.stringify(forged)).toString('base64url');
  assert.throws(() => readKey(`${prefix}.${newBody}.${sig}`, publicPem), /not valid/);
});

test('garbage text is rejected', () => {
  assert.throws(() => readKey('hello', publicPem), /not a valid license key/);
  assert.throws(() => readKey('', publicPem), /not a valid license key/);
});

test('missing key shows missing state', () => {
  const r = evaluateLicense({ key: '', publicKeyPem: publicPem, today: '2026-12-12', lastSeen: null });
  assert.equal(r.state, 'missing');
});

test('5-day trial: valid, then expiring warning, then expired after the date', () => {
  const k = key('2026-12-17');
  assert.equal(evaluateLicense({ key: k, publicKeyPem: publicPem, today: '2026-12-12', lastSeen: null }).state, 'expiring');
  assert.equal(evaluateLicense({ key: k, publicKeyPem: publicPem, today: '2026-12-17', lastSeen: '2026-12-12' }).state, 'expiring');
  const after = evaluateLicense({ key: k, publicKeyPem: publicPem, today: '2026-12-18', lastSeen: '2026-12-17' });
  assert.equal(after.state, 'expired');
  assert.equal(after.daysLeft, -1);
});

test('a 50-year key is a valid long license with many days left', () => {
  const k = key('2076-12-12');
  const r = evaluateLicense({ key: k, publicKeyPem: publicPem, today: '2026-12-12', lastSeen: null });
  assert.equal(r.state, 'valid');
  assert.equal(r.daysLeft, daysBetween('2026-12-12', '2076-12-12'));
});

test('lifetime key never expires', () => {
  const k = signPayload({ v: 1, shop: 'Test Shop', issued: '2026-12-12', expires: null }, privatePem);
  const r = evaluateLicense({ key: k, publicKeyPem: publicPem, today: '2090-01-01', lastSeen: null });
  assert.equal(r.state, 'valid');
  assert.equal(r.expires, null);
});

test('setting the computer clock back is detected', () => {
  const r = evaluateLicense({ key: key('2027-06-01'), publicKeyPem: publicPem, today: '2026-12-01', lastSeen: '2026-12-10' });
  assert.equal(r.state, 'clock-error');
});

test('generator: builds payloads and rejects bad input', () => {
  assert.deepEqual(buildPayload({ shop: ' Ali Shop ', expires: '2026-12-17', issued: '2026-12-12' }), {
    v: 1, shop: 'Ali Shop', issued: '2026-12-12', expires: '2026-12-17',
  });
  assert.equal(buildPayload({ shop: 'A', expires: 'lifetime', issued: '2026-12-12' }).expires, null);
  assert.throws(() => buildPayload({ shop: '', expires: 'lifetime' }), /--shop/);
  assert.throws(() => buildPayload({ shop: 'A' }), /--expires/);
  assert.throws(() => buildPayload({ shop: 'A', expires: '2026-02-30', issued: '2026-01-01' }), /not a real date/);
  assert.throws(() => buildPayload({ shop: 'A', expires: '2026-01-01', issued: '2026-12-12' }), /before the issue/);
});
