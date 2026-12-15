// Second-copy backups: the copy goes to the chosen folder (for example Google Drive),
// old copies are removed, and failures are reported in plain words.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';

const pair = crypto.generateKeyPairSync('ed25519');
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' });

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-backup-'));
const dataDir = path.join(root, 'data');
const driveDir = path.join(root, 'Google Drive', 'ShopBackups');
fs.mkdirSync(driveDir, { recursive: true });

let app;
let base;

async function call(method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

before(async () => {
  app = createApp({ machineCode: () => 'TEST-PC', dataDir, publicKeyPem: publicPem, todayFn: () => '2026-12-12', port: 0 });
  base = `http://127.0.0.1:${await app.listen()}`;
});

after(async () => {
  await app.close();
  fs.rmSync(root, { recursive: true, force: true });
});

test('no folder chosen yet: backup still works, and the status says so', async () => {
  const res = await call('POST', '/api/backup/test', {});
  assert.equal(res.status, 200);
  assert.equal(res.data.copied, false);
  assert.match(res.data.copyError, /No backup folder is chosen/);
  assert.ok(fs.existsSync(res.data.file));
});

test('a missing folder is refused when saving the setting', async () => {
  const res = await call('PUT', '/api/settings/backup', { folder: path.join(root, 'nope') });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /missing/);
  assert.equal((await call('GET', '/api/settings/backup')).data.folder, null);
});

test('saving the Google Drive folder works, and a backup is copied into it', async () => {
  const saved = await call('PUT', '/api/settings/backup', { folder: driveDir });
  assert.equal(saved.status, 200);
  const status = (await call('GET', '/api/settings/backup')).data;
  assert.equal(status.folder, driveDir);
  assert.equal(status.problem, null);

  const res = await call('POST', '/api/backup/test', {});
  assert.equal(res.status, 200);
  assert.equal(res.data.copied, true);
  assert.equal(res.data.copyError, null);
  assert.ok(fs.existsSync(res.data.copiedTo));
  assert.equal(path.dirname(res.data.copiedTo), driveDir);
  assert.equal(fs.readFileSync(res.data.copiedTo).length, fs.readFileSync(res.data.file).length);
});

test('the last backup result is remembered for the home screen', async () => {
  const status = (await call('GET', '/api/settings/backup')).data;
  assert.equal(status.lastBackup.copied, true);
  assert.equal(status.lastBackup.copyError, null);
});

test('if the Drive folder disappears, the backup still saves locally and the error is reported', async () => {
  const gone = path.join(root, 'Google Drive', 'Gone');
  fs.mkdirSync(gone, { recursive: true });
  await call('PUT', '/api/settings/backup', { folder: gone });
  fs.rmSync(gone, { recursive: true, force: true });

  const res = await call('POST', '/api/backup/test', {});
  assert.equal(res.status, 200);
  assert.equal(res.data.copied, false);
  assert.match(res.data.copyError, /missing/);
  assert.ok(fs.existsSync(res.data.file), 'local backup still made');
  const status = (await call('GET', '/api/settings/backup')).data;
  assert.match(status.lastBackup.copyError, /missing/);
  assert.match(status.problem, /missing/);
});

test('the app page is served with every screen script and the style', async () => {
  const page = await fetch(base + '/');
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /<script type="module" src="\/js\/main.js">/);
  const screens = ['main', 'lib', 'screens/home', 'screens/sale-new', 'screens/sale', 'screens/lists',
    'screens/customers', 'screens/customer-picker', 'screens/products', 'screens/stock',
    'screens/expenses', 'screens/reports', 'screens/settings'];
  for (const s of screens) {
    const r = await fetch(`${base}/js/${s}.js`);
    assert.equal(r.status, 200, `${s}.js is served`);
    assert.match(r.headers.get('content-type'), /javascript/);
  }
  assert.equal((await fetch(base + '/shared/engine.js')).status, 200, 'the rules file is served for the live preview');
  assert.match(await (await fetch(base + '/js/screens/settings.js')).text(), /Backup folder/);
  assert.equal((await fetch(base + '/style.css')).status, 200);
  assert.equal((await fetch(base + '/../package.json')).status, 404, 'files outside public are not served');
});

test('a settings file saved by Windows PowerShell (with a BOM) is read and the program still starts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-bom-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), '﻿' + JSON.stringify({ backupFolder: driveDir }));
  const app2 = createApp({ machineCode: () => 'TEST-PC', dataDir: dir, publicKeyPem: publicPem, todayFn: () => '2026-12-12', port: 0 });
  const port = await app2.listen();
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/settings/backup`);
    const data = await r.json();
    assert.equal(r.status, 200);
    assert.equal(data.folder, driveDir);
  } finally {
    await app2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a damaged settings file does not stop the program from starting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-broken-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), '{ this is not json');
  const app2 = createApp({ machineCode: () => 'TEST-PC', dataDir: dir, publicKeyPem: publicPem, todayFn: () => '2026-12-12', port: 0 });
  const port = await app2.listen();
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/settings/backup`);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).folder, null);
  } finally {
    await app2.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('only the newest 30 copies are kept in the Drive folder', async () => {
  await call('PUT', '/api/settings/backup', { folder: driveDir });
  for (let i = 0; i < 35; i++) {
    fs.writeFileSync(path.join(driveDir, `shop-backup-2026-01-01-${String(1000000000000 + i)}.db`), 'x');
  }
  await call('POST', '/api/backup/test', {});
  const copies = fs.readdirSync(driveDir).filter((f) => /^shop-backup-.*\.db$/.test(f));
  assert.equal(copies.length, 30);
  assert.ok(!copies.includes('shop-backup-2026-01-01-1000000000000.db'), 'oldest removed');
});
