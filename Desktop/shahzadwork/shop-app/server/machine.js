// The Computer code: a short code that belongs to one computer.
// A license key is made for one Computer code, so it does not work on another computer.
//
// It is made from two IDs that Windows already keeps:
//   - MachineGuid: made when Windows is installed.
//   - LastConfig:  the ID of the main board (the same on every Windows restart).
// The IDs themselves are never shown or sent, only a short fingerprint of them.
// A new main board or a fresh Windows gives a new code, and then a new key is needed.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';

// No 0/O, 1/I/L or U, so a code read from a photo or over the phone is hard to get wrong.
const LETTERS = '23456789ABCDEFGHJKMNPQRSTVWXYZ';
const BODY = 10;

function toLetters(text, count) {
  let n = BigInt(`0x${crypto.createHash('sha256').update(text).digest('hex')}`);
  let out = '';
  for (let i = 0; i < count; i++) {
    out += LETTERS[Number(n % BigInt(LETTERS.length))];
    n /= BigInt(LETTERS.length);
  }
  return out;
}

// 10 letters of fingerprint + 2 check letters that catch typing mistakes: "ABCD-EFGH-JKMN".
export function codeFromIds(windowsId, boardId) {
  const body = toLetters(`shop-manager|${windowsId.toLowerCase()}|${boardId.toLowerCase()}`, BODY);
  return (body + toLetters(`check|${body}`, 2)).match(/.{4}/g).join('-');
}

// Cleans a code typed by hand. Returns null when it is not a real Computer code.
export function cleanCode(input) {
  const raw = String(input ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (raw.length !== BODY + 2) return null;
  const body = raw.slice(0, BODY);
  if (toLetters(`check|${body}`, 2) !== raw.slice(BODY)) return null;
  return raw.match(/.{4}/g).join('-');
}

function readRegistry(key, name) {
  const reg = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const out = execFileSync(reg, ['query', key, '/v', name, '/reg:64'], {
        encoding: 'utf8', windowsHide: true, timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'],
      });
      const found = out.match(/REG_SZ\s+(\S+)/);
      if (found) return found[1];
    } catch { /* try again */ }
  }
  return '';
}

let cached = null;
// Returns this computer's code, or null if Windows did not give its ID.
export function getMachineCode() {
  if (cached) return cached;
  const windowsId = readRegistry('HKLM\\SOFTWARE\\Microsoft\\Cryptography', 'MachineGuid');
  if (!windowsId) return null;
  const boardId = readRegistry('HKLM\\SYSTEM\\HardwareConfig', 'LastConfig');
  cached = codeFromIds(windowsId, boardId);
  return cached;
}
