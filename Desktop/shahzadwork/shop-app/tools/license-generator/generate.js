// Creates a license key for one shop.
//
//   npm run license:make -- --shop "Shop Name" --expires 2026-12-17
//   npm run license:make -- --shop "Shop Name" --expires lifetime
//
// --expires  YYYY-MM-DD (the last day the program works) or "lifetime".
// --issued   optional, defaults to today.
//
// Every key is also written to license-log.csv in this folder, so you can see later
// which key was given to which shop and when.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { signPayload } from '../../server/license.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const privatePath = path.join(here, 'private-key.pem');
const logPath = path.join(here, 'license-log.csv');

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      out[argv[i].slice(2)] = argv[i + 1];
      i++;
    }
  }
  return out;
}

function todayLocal() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function buildPayload({ shop, expires, issued }) {
  if (!shop || !shop.trim()) throw new Error('--shop is required');
  if (!expires) throw new Error('--expires is required (YYYY-MM-DD or "lifetime")');
  let exp;
  if (expires === 'lifetime') {
    exp = null;
  } else {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(expires)) throw new Error('--expires must look like 2026-12-17');
    const [y, m, d] = expires.split('-').map(Number);
    const check = new Date(Date.UTC(y, m - 1, d));
    if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) throw new Error('--expires is not a real date');
    exp = expires;
  }
  const issuedDate = issued || todayLocal();
  if (exp !== null && exp < issuedDate) throw new Error('--expires is before the issue date');
  return { v: 1, shop: shop.trim(), issued: issuedDate, expires: exp };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const payload = buildPayload({ shop: args.shop, expires: args.expires, issued: args.issued });
  if (!fs.existsSync(privatePath)) {
    throw new Error('No private key found. Run "npm run license:keygen" first.');
  }
  const privateKey = fs.readFileSync(privatePath, 'utf8');
  const key = signPayload(payload, privateKey);
  const line = [payload.issued, payload.shop, payload.expires ?? 'lifetime', key].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',');
  if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, 'issued,shop,expires,key\n');
  fs.appendFileSync(logPath, `${line}\n`);
  console.log('\nLicense key for', payload.shop);
  console.log('Expires:', payload.expires ?? 'never (lifetime)');
  console.log('\n' + key + '\n');
  console.log('Saved in license-log.csv');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error('Error:', err.message);
    process.exit(1);
  }
}
