// Creates a license key for one shop computer.
// Easiest way: double-click "Make License Key.cmd" in the shop-app folder. It asks the questions.
//
//   npm run license:make -- --computer ABCD-EFGH-JKMN --shop "Shop Name" --expires 2026-12-17
//   npm run license:make -- --computer ABCD-EFGH-JKMN --shop "Shop Name" --expires lifetime
//
// --computer the Computer code shown on the shop's Settings screen ("this" = this computer).
// --expires  YYYY-MM-DD (the last day the program works) or "lifetime".
// --issued   optional, defaults to today.
//
// Every key is also written to license-log.csv in this folder, so you can see later
// which key was given to which shop and when.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline/promises';
import { spawnSync } from 'node:child_process';
import { signPayload } from '../../server/license.js';
import { cleanCode, getMachineCode } from '../../server/machine.js';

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

export function buildPayload({ shop, expires, issued, computer }) {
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
  const machine = cleanCode(computer === 'this' ? getMachineCode() : computer);
  if (!machine) throw new Error('The Computer code is missing or typed wrong. Copy it again from the Settings screen.');
  return { v: 1, shop: shop.trim(), issued: issuedDate, expires: exp, machine };
}

// Asks the three questions, and asks again when an answer is wrong.
async function askArgs() {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ask = async (question, check) => {
    for (;;) {
      const answer = (await rl.question(question)).trim();
      try {
        check(answer);
        return answer;
      } catch (err) {
        console.log(`  ${err.message}`);
      }
    }
  };
  const good = { shop: 'x', expires: 'lifetime' };
  console.log('Make a license key for one shop computer.\n');
  const computer = await ask('Computer code (from the shop\'s Settings screen): ', (v) => buildPayload({ ...good, computer: v, issued: '2026-01-01' }));
  const shop = await ask('Shop name: ', (v) => { if (!v) throw new Error('Type the shop name.'); });
  const expires = await ask('Last day it works, like 2027-12-31 (or press Enter for lifetime): ',
    (v) => buildPayload({ shop: 'x', computer, expires: v || 'lifetime' }));
  rl.close();
  return { computer, shop, expires: expires || 'lifetime' };
}

async function main() {
  const asking = process.argv.includes('--ask');
  const args = asking ? await askArgs() : parseArgs(process.argv.slice(2));
  const payload = buildPayload({ shop: args.shop, expires: args.expires, issued: args.issued, computer: args.computer });
  if (!fs.existsSync(privatePath)) {
    throw new Error('No private key found. Run "npm run license:keygen" first.');
  }
  const privateKey = fs.readFileSync(privatePath, 'utf8');
  const key = signPayload(payload, privateKey);
  const line = [payload.issued, payload.shop, payload.expires ?? 'lifetime', key, payload.machine].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(',');
  if (!fs.existsSync(logPath)) fs.writeFileSync(logPath, 'issued,shop,expires,key,computer\n');
  fs.appendFileSync(logPath, `${line}\n`);
  console.log('\nLicense key for', payload.shop);
  console.log('Expires:', payload.expires ?? 'never (lifetime)');
  console.log('\n' + key + '\n');
  console.log('Saved in license-log.csv');
  if (asking) {
    const copied = spawnSync('clip.exe', { input: key }).status === 0;
    if (copied) console.log('The key is also copied. Paste it in WhatsApp or in the shop\'s Settings screen.');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
  });
}
