// Local web server. Runs only on this computer (127.0.0.1). No internet needed.
// Start with:  npm start   then open  http://127.0.0.1:3000
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, BusinessError, localToday } from './store.js';
import { evaluateLicense } from './license.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const publicDir = path.join(root, 'public');
const sharedDir = path.join(root, 'shared');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const BACKUP_KEEP = 60;

// Routes that are allowed even when the license is not valid.
const ALWAYS_ALLOWED_WRITES = new Set(['/api/license', '/api/backup', '/api/backup/test', '/api/settings/backup']);
const SECOND_COPY_KEEP = 30;

export function createApp({ dataDir, publicKeyPem, todayFn = localToday, port = 0, host = '127.0.0.1' }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbFile = path.join(dataDir, 'shop.db');
  const keyFile = path.join(dataDir, 'license.key');
  const clockFile = path.join(dataDir, 'clock.json');
  const backupDir = path.join(dataDir, 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const store = new Store(dbFile);

  const readText = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '');
  const readClock = () => {
    if (!fs.existsSync(clockFile)) return null;
    return JSON.parse(fs.readFileSync(clockFile, 'utf8')).lastSeen || null;
  };

  // Checks the license now and remembers the latest date seen (for clock tampering).
  function licenseStatus() {
    const result = evaluateLicense({
      key: readText(keyFile),
      publicKeyPem,
      today: todayFn(),
      lastSeen: readClock(),
    });
    if (result.newLastSeen && result.newLastSeen !== readClock()) {
      fs.writeFileSync(clockFile, JSON.stringify({ lastSeen: result.newLastSeen }));
    }
    return result;
  }

  // Second copy: a folder the owner chooses, e.g. inside Google Drive for desktop.
  const settingsFile = path.join(dataDir, 'settings.json');
  const readSettings = () => (fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {});
  const writeSettings = (s) => fs.writeFileSync(settingsFile, JSON.stringify(s, null, 2));

  // Returns null when the folder can be used, otherwise a plain-English reason.
  function checkFolder(folder) {
    if (!folder) return 'No backup folder is chosen yet.';
    if (!fs.existsSync(folder) || !fs.statSync(folder).isDirectory()) {
      return 'The backup folder is missing. Check that Google Drive is running and the folder still exists.';
    }
    const probe = path.join(folder, `.shop-write-test-${Date.now()}`);
    try {
      fs.writeFileSync(probe, 'ok');
      fs.rmSync(probe, { force: true });
      return null;
    } catch {
      return 'The program cannot write to the backup folder. Check its permissions.';
    }
  }

  function copyToSecondPlace(file, folder, today, stamp) {
    const dest = path.join(folder, `shop-backup-${today}-${stamp}.db`);
    fs.copyFileSync(file, dest);
    const old = fs.readdirSync(folder)
      .filter((f) => /^shop-backup-.*\.db$/.test(f))
      .sort();
    for (const name of old.slice(0, Math.max(0, old.length - SECOND_COPY_KEEP))) {
      fs.rmSync(path.join(folder, name), { force: true });
    }
    return dest;
  }

  function backupNow(reason = 'manual') {
    const today = todayFn();
    const stamp = Date.now();
    const file = path.join(backupDir, `shop-${today}-${stamp}.db`);
    store.backupTo(file);
    // Keep only the newest local backups.
    const files = fs.readdirSync(backupDir).filter((f) => f.endsWith('.db')).sort();
    for (const old of files.slice(0, Math.max(0, files.length - BACKUP_KEEP))) {
      fs.rmSync(path.join(backupDir, old), { force: true });
    }

    const result = { file, reason, copied: false, copiedTo: null, copyError: null };
    const settings = readSettings();
    if (!settings.backupFolder) {
      result.copyError = checkFolder('');
    } else {
      const problem = checkFolder(settings.backupFolder);
      if (problem) {
        result.copyError = problem;
      } else {
        try {
          result.copiedTo = copyToSecondPlace(file, settings.backupFolder, today, stamp);
          result.copied = true;
        } catch (err) {
          result.copyError = `Copy failed: ${err.message}`;
        }
      }
    }
    // Remember the last result so the home screen can show it.
    writeSettings({
      ...settings,
      lastBackup: { at: new Date(stamp).toISOString(), reason, copied: result.copied, copyError: result.copyError },
    });
    return result;
  }

  // Automatic backup once a day, when the program starts or is used.
  function dailyBackupIfNeeded() {
    const today = todayFn();
    const has = fs.readdirSync(backupDir).some((f) => f.startsWith(`shop-${today}-`));
    if (!has) backupNow('daily');
  }
  dailyBackupIfNeeded();

  async function handleApi(req, res, url, body) {
    const send = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(data));
    };
    const parts = url.pathname.split('/').filter(Boolean); // ['api', ...]
    const method = req.method;
    const q = url.searchParams;
    const id = (i) => Number(parts[i]);
    const today = todayFn();

    // Block changes when the license is not valid. Viewing still works.
    const lic = licenseStatus();
    const isWrite = method !== 'GET';
    if (isWrite && !ALWAYS_ALLOWED_WRITES.has(url.pathname) && !['valid', 'expiring'].includes(lic.state)) {
      return send(403, { error: lic.message, license: lic });
    }

    // ---- License and status ----
    if (url.pathname === '/api/status' && method === 'GET') {
      return send(200, { license: lic, today, appName: 'Shop Manager' });
    }
    if (url.pathname === '/api/license' && method === 'POST') {
      const key = String(body.key || '').trim();
      // Check the key before saving it.
      const check = evaluateLicense({ key, publicKeyPem, today, lastSeen: readClock() });
      if (check.state === 'invalid' || check.state === 'missing') {
        return send(400, { error: check.message });
      }
      fs.writeFileSync(keyFile, key);
      return send(200, { license: licenseStatus() });
    }
    if (url.pathname === '/api/backup' && method === 'POST') {
      return send(200, backupNow('manual'));
    }
    if (url.pathname === '/api/backup/test' && method === 'POST') {
      // Same as a manual backup; the answer says whether the second copy worked.
      return send(200, backupNow('test'));
    }
    if (url.pathname === '/api/settings/backup' && method === 'GET') {
      const s = readSettings();
      return send(200, {
        folder: s.backupFolder || null,
        problem: checkFolder(s.backupFolder || ''),
        lastBackup: s.lastBackup || null,
      });
    }
    if (url.pathname === '/api/settings/backup' && method === 'PUT') {
      const folder = String(body.folder || '').trim();
      const problem = checkFolder(folder);
      if (problem) return send(400, { error: problem });
      writeSettings({ ...readSettings(), backupFolder: folder });
      return send(200, { folder });
    }

    // ---- Home and reports ----
    if (url.pathname === '/api/home' && method === 'GET') {
      return send(200, {
        today: store.report(today, today),
        due: store.dueList(today),
        totals: store.report(today, today),
      });
    }
    if (url.pathname === '/api/reports' && method === 'GET') {
      const from = q.get('from') || today;
      const to = q.get('to') || today;
      return send(200, {
        summary: store.report(from, to),
        sales: store.salesInRange(from, to),
        expenses: store.listExpenses(from, to),
      });
    }
    if (url.pathname === '/api/due' && method === 'GET') {
      return send(200, store.dueList(q.get('date') || today));
    }

    // ---- Catalog ----
    if (url.pathname === '/api/catalog' && method === 'GET') {
      return send(200, { categories: store.catalog() });
    }
    if (url.pathname === '/api/sellable' && method === 'GET') {
      return send(200, { variants: store.sellableVariants() });
    }
    if (url.pathname === '/api/categories' && method === 'POST') {
      return send(200, { id: store.addCategory(body) });
    }
    if (parts[1] === 'categories' && parts.length === 3 && method === 'PUT') {
      store.renameCategory(id(2), body);
      return send(200, { ok: true });
    }
    if (url.pathname === '/api/products' && method === 'POST') {
      return send(200, { id: store.addProduct(body) });
    }
    if (parts[1] === 'products' && parts.length === 3 && method === 'PUT') {
      store.updateProduct(id(2), body);
      return send(200, { ok: true });
    }
    if (url.pathname === '/api/variants' && method === 'POST') {
      return send(200, { id: store.addVariant(body) });
    }
    if (parts[1] === 'variants' && parts.length === 3 && method === 'PUT') {
      store.updateVariant(id(2), body);
      return send(200, { ok: true });
    }
    if (parts[1] === 'variants' && parts[3] === 'stock' && method === 'POST') {
      store.adjustStock(id(2), body);
      return send(200, { ok: true });
    }

    // ---- Suppliers and purchases ----
    if (url.pathname === '/api/suppliers' && method === 'GET') {
      return send(200, { suppliers: store.listSuppliers() });
    }
    if (url.pathname === '/api/suppliers' && method === 'POST') {
      return send(200, { id: store.addSupplier(body) });
    }
    if (parts[1] === 'suppliers' && parts.length === 3 && method === 'GET') {
      return send(200, store.supplierDetail(id(2)));
    }
    if (parts[1] === 'suppliers' && parts.length === 3 && method === 'PUT') {
      store.updateSupplier(id(2), body);
      return send(200, { ok: true });
    }
    if (parts[1] === 'suppliers' && parts[3] === 'pay' && method === 'POST') {
      return send(200, { id: store.paySupplier(id(2), body) });
    }
    if (url.pathname === '/api/purchases' && method === 'POST') {
      return send(200, { id: store.addPurchase(body) });
    }

    // ---- Customers ----
    if (url.pathname === '/api/customers' && method === 'GET') {
      return send(200, { customers: store.listCustomers(q.get('q') || '') });
    }
    if (url.pathname === '/api/customers' && method === 'POST') {
      return send(200, { id: store.addCustomer(body) });
    }
    if (parts[1] === 'customers' && parts.length === 3 && method === 'GET') {
      return send(200, store.customerDetail(id(2)));
    }
    if (parts[1] === 'customers' && parts.length === 3 && method === 'PUT') {
      store.updateCustomer(id(2), body);
      return send(200, { ok: true });
    }

    // ---- Sales ----
    if (url.pathname === '/api/sales' && method === 'GET') {
      return send(200, { sales: store.listSales({ from: q.get('from') || undefined, to: q.get('to') || undefined }) });
    }
    if (url.pathname === '/api/sales' && method === 'POST') {
      return send(200, { id: store.addSale(body) });
    }
    if (parts[1] === 'sales' && parts.length === 3 && method === 'GET') {
      return send(200, store.saleDetail(id(2)));
    }
    if (parts[1] === 'sales' && parts[3] === 'payments' && method === 'POST') {
      return send(200, store.receivePayment(id(2), body));
    }
    if (parts[1] === 'sales' && parts[3] === 'payoff' && method === 'POST') {
      return send(200, store.earlyPayoff(id(2), body));
    }
    if (parts[1] === 'sales' && parts[3] === 'extend' && method === 'POST') {
      return send(200, store.extendSale(id(2), body));
    }

    // ---- Expenses ----
    if (url.pathname === '/api/expenses' && method === 'GET') {
      return send(200, { expenses: store.listExpenses(q.get('from') || today, q.get('to') || today) });
    }
    if (url.pathname === '/api/expenses' && method === 'POST') {
      return send(200, { id: store.addExpense(body) });
    }

    return send(404, { error: 'Not found' });
  }

  function serveStatic(req, res, url) {
    let rel = decodeURIComponent(url.pathname);
    let base = publicDir;
    if (rel.startsWith('/shared/')) {
      base = sharedDir;
      rel = rel.slice('/shared'.length);
    }
    if (rel === '/' || rel === '') rel = '/index.html';
    const file = path.normalize(path.join(base, rel));
    if (!file.startsWith(base)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404);
      return res.end('Not found');
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(file).pipe(res);
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || host}`);
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; if (raw.length > 5e6) req.destroy(); });
    req.on('end', async () => {
      try {
        if (url.pathname.startsWith('/api/')) {
          let body = {};
          if (raw) {
            try { body = JSON.parse(raw); } catch { throw new BusinessError('Bad request data'); }
          }
          await handleApi(req, res, url, body);
        } else {
          serveStatic(req, res, url);
        }
      } catch (err) {
        const status = err instanceof BusinessError ? 400 : 500;
        if (status === 500) console.error(err);
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: status === 500 ? 'Something went wrong. Please try again.' : err.message }));
      }
    });
  });

  return {
    store,
    server,
    backupNow,
    licenseStatus,
    listen() {
      return new Promise((resolve) => server.listen(port, host, () => resolve(server.address().port)));
    },
    close() {
      return new Promise((resolve) => server.close(() => { store.close(); resolve(); }));
    },
  };
}

// Start when run directly: npm start
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const publicKeyPem = fs.readFileSync(path.join(here, 'license-public.pem'), 'utf8');
  const dataDir = process.env.SHOP_DATA || path.join(root, 'data');
  const port = Number(process.env.PORT || 3000);
  const app = createApp({ dataDir, publicKeyPem, port });
  app.listen().then((p) => {
    console.log(`Shop Manager running at http://127.0.0.1:${p}`);
    console.log(`Data folder: ${dataDir}`);
  });
}
