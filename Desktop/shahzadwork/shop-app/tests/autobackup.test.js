// Automatic backups: at start, and every few hours only when something changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp, AUTO_BACKUP_HOURS } from '../server/index.js';
import { signPayload } from '../server/license.js';

const pair = crypto.generateKeyPairSync('ed25519');
const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' });
const today = '2026-12-12';
const count = (dir) => fs.readdirSync(path.join(dir, 'backups')).filter((f) => f.endsWith('.db')).length;

async function start(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'license.key'),
    signPayload({ v: 1, machine: 'TEST-PC', shop: 'Test', issued: today, expires: null }, privatePem));
  const app = createApp({ machineCode: () => 'TEST-PC', dataDir, publicKeyPem: publicPem, todayFn: () => today, autoBackupMs: 0 });
  const port = await app.listen();
  const post = async (route, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json() };
  };
  return { app, post };
}

test('backup every 6 hours, only when something changed', async () => {
  assert.equal(AUTO_BACKUP_HOURS, 6);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-auto-'));
  const { app, post } = await start(dir);
  assert.equal(count(dir), 1, 'one backup when the program starts');
  // Nothing changed: no new backup.
  assert.equal(app.autoBackupIfChanged(), null);
  assert.equal(count(dir), 1);
  // Something changed: a new backup.
  assert.equal((await post('/api/categories', { name: 'Fans' })).status, 200);
  const r = app.autoBackupIfChanged();
  assert.equal(r.reason, 'auto');
  assert.ok(fs.existsSync(r.file));
  assert.equal(count(dir), 2);
  // The new backup has the change in it.
  const { DatabaseSync } = await import('node:sqlite');
  const copy = new DatabaseSync(r.file, { readOnly: true });
  assert.equal(copy.prepare("SELECT count(*) n FROM categories WHERE name = 'Fans'").get().n, 1);
  copy.close();
  // Nothing changed again: no new backup.
  assert.equal(app.autoBackupIfChanged(), null);
  assert.equal(count(dir), 2);
  // A manual backup also counts, so the next check makes no extra copy.
  await post('/api/categories', { name: 'Heaters' });
  assert.equal((await post('/api/backup', {})).status, 200);
  assert.equal(app.autoBackupIfChanged(), null);
  assert.equal(count(dir), 3);
  await app.close();
});

test('on start: a backup is made if data changed after the newest backup of today', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-start-'));
  let { app, post } = await start(dir);
  assert.equal(count(dir), 1);
  // Opened again with no changes: no extra backup.
  await app.close();
  ({ app, post } = await start(dir));
  assert.equal(count(dir), 1, 'no change, no extra backup');
  // Work done, then the program is closed before any 6-hour backup.
  await new Promise((r) => setTimeout(r, 1100));
  await post('/api/categories', { name: 'Coolers' });
  await app.close();
  // Opened again the same day: that work is backed up straight away.
  ({ app } = await start(dir));
  assert.equal(count(dir), 2);
  await app.close();
});
