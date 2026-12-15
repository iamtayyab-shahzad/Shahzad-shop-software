// License keys. The shop app only CHECKS keys (with a public key).
// Keys are CREATED on the developer's computer with a private key that never
// leaves that computer (see tools/license-generator). Nothing is hidden: the
// shop sees the license status and expiry date on the Settings screen.
//
// Key format:  SHOP1.<base64url of JSON payload>.<base64url of signature>
// Payload:     { v: 1, shop: "Shop name", issued: "2026-12-12", expires: "2026-12-17" | null,
//                machine: "ABCD-EFGH-JKMN" }
//              expires null = lifetime license.
//              machine = the Computer code the key was made for (see machine.js).
import crypto from 'node:crypto';

const PREFIX = 'SHOP1';
const WARN_DAYS = 7;

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function fromB64url(text) {
  return Buffer.from(text, 'base64url');
}

export function signPayload(payload, privateKeyPem) {
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(body), privateKeyPem);
  return `${PREFIX}.${body}.${b64url(sig)}`;
}

// Returns the payload if the key is genuine, otherwise throws.
export function readKey(key, publicKeyPem) {
  const parts = String(key || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) throw new Error('This is not a valid license key');
  const [, body, sig] = parts;
  const ok = crypto.verify(null, Buffer.from(body), publicKeyPem, fromB64url(sig));
  if (!ok) throw new Error('This license key is not valid for this program');
  const payload = JSON.parse(fromB64url(body).toString('utf8'));
  if (payload.v !== 1 || typeof payload.shop !== 'string') throw new Error('This license key is not valid');
  if (payload.expires !== null && !/^\d{4}-\d{2}-\d{2}$/.test(payload.expires)) {
    throw new Error('This license key has a bad expiry date');
  }
  return payload;
}

// Whole days from `from` to `to` (both "YYYY-MM-DD").
export function daysBetween(from, to) {
  const toUtc = (iso) => {
    const [y, m, d] = iso.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtc(to) - toUtc(from)) / 86400000);
}

// Decides the state of the license.
// states: missing | invalid | other-computer | clock-error | expired | valid | expiring
// lastSeen: the latest date the program has run on this computer (stops
// the clock from being set back to keep an expired license running).
export function evaluateLicense({ key, publicKeyPem, today, lastSeen, machine }) {
  if (!key) {
    return { state: 'missing', message: 'No license key entered yet.' };
  }
  let payload;
  try {
    payload = readKey(key, publicKeyPem);
  } catch (err) {
    return { state: 'invalid', message: err.message };
  }
  // A key works only on the computer it was made for. Records can still be viewed and backed up.
  if (!machine || payload.machine !== machine) {
    return {
      state: 'other-computer',
      shop: payload.shop,
      message: machine
        ? `This license key is not for this computer. Send the Computer code ${machine} to your software provider to get a key for it.`
        : 'This computer did not give its Computer code. Restart the computer and open the program again.',
    };
  }
  if (lastSeen && today < lastSeen) {
    return {
      state: 'clock-error',
      message: `The computer date (${today}) is earlier than the last date this program was used (${lastSeen}). Set the date back to today.`,
      shop: payload.shop,
      newLastSeen: lastSeen,
    };
  }
  const newLastSeen = !lastSeen || today > lastSeen ? today : lastSeen;
  if (payload.expires === null) {
    return { state: 'valid', shop: payload.shop, expires: null, daysLeft: null, newLastSeen, message: 'Lifetime license.' };
  }
  const daysLeft = daysBetween(today, payload.expires);
  if (daysLeft < 0) {
    return {
      state: 'expired',
      shop: payload.shop,
      expires: payload.expires,
      daysLeft,
      newLastSeen,
      message: `License expired on ${payload.expires}. You can still view and export your records. Enter a new license key to add or change data.`,
    };
  }
  return {
    state: daysLeft <= WARN_DAYS ? 'expiring' : 'valid',
    shop: payload.shop,
    expires: payload.expires,
    daysLeft,
    newLastSeen,
    message: daysLeft <= WARN_DAYS
      ? `License ends on ${payload.expires} (${daysLeft} day(s) left). Contact the software provider to renew.`
      : `License valid until ${payload.expires}.`,
  };
}
