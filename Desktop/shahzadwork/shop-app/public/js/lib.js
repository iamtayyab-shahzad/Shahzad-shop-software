// Small helpers shared by every screen.
import { parseMoney, formatMoney } from '/shared/money.js';

// ---------- Safe HTML ----------
// html`...` escapes every value put inside it, so a customer name can never break the page.
class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(s);

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function renderValue(v) {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(renderValue).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}
export function html(strings, ...values) {
  let out = '';
  strings.forEach((s, i) => { out += s + (i < values.length ? renderValue(values[i]) : ''); });
  return raw(out);
}

// ---------- Talking to the program ----------
export class ApiError extends Error {}

export async function api(method, route, body) {
  const res = await fetch(route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) throw new ApiError(data.error || `Something went wrong (${res.status})`);
  return data;
}
export const get = (route) => api('GET', route);
export const post = (route, body) => api('POST', route, body || {});
export const put = (route, body) => api('PUT', route, body || {});
export const del = (route) => api('DELETE', route);

// ---------- Product pictures ----------
// Address of a product's picture, or '' when it has none. The version makes the
// browser load the new picture after it is changed.
export function productImageUrl(productId, version) {
  return version ? `/api/products/${productId}/image?v=${encodeURIComponent(version)}` : '';
}
export function thumb(productId, version, size = 'sm') {
  const src = productImageUrl(productId, version);
  return src ? html`<img class="thumb ${size}" src="${src}" alt="" loading="lazy">`
    : html`<span class="thumb ${size} empty" title="No picture">No picture</span>`;
}

// Shrinks a picture file to at most `max` pixels on its longest side and returns it
// as a JPEG data string, ready to send to the program. Keeps the database small.
export function shrinkImage(file, max = 800) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith('image/')) {
      reject(new ApiError('Please choose a picture file (JPG, PNG or WebP).'));
      return;
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.width * scale));
      canvas.height = Math.max(1, Math.round(img.height * scale));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff'; // transparent PNGs get a white background
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new ApiError('This picture could not be opened.')); };
    img.src = url;
  });
}

// ---------- Money ----------
export const CURRENCY = 'Rs';

// Shows 30000.00 as "30,000" and 30000.50 as "30,000.50".
export function money(minor) {
  const s = formatMoney(Number(minor) || 0);
  return s.endsWith('.00') ? s.slice(0, -3) : s;
}
export function rs(minor) {
  return `${CURRENCY} ${money(minor)}`;
}
// Reads an amount the user typed. Empty means 0 when allowEmpty is true.
export function readMoney(text, label, { allowEmpty = false } = {}) {
  const t = String(text ?? '').trim();
  if (!t) {
    if (allowEmpty) return 0;
    throw new ApiError(`${label}: please type an amount`);
  }
  try { return parseMoney(t); } catch { throw new ApiError(`${label}: "${t}" is not a valid amount. Type numbers like 20000 or 20000.50`); }
}
// For putting an amount back into an input box.
export function moneyInput(minor) {
  return money(minor).replace(/,/g, '');
}
export function readWhole(text, label, { min = 1 } = {}) {
  const t = String(text ?? '').trim();
  if (!/^-?\d+$/.test(t)) throw new ApiError(`${label}: type a whole number`);
  const n = Number(t);
  if (n < min) throw new ApiError(`${label} must be at least ${min}`);
  return n;
}

// ---------- Dates ----------
let serverToday = null;
export function setToday(d) { serverToday = d; }
export function today() {
  if (serverToday) return serverToday;
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
// "2026-12-12" -> "12 Dec 2026"
export function niceDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}
export function monthStart(iso) { return iso.slice(0, 8) + '01'; }
export function addDaysIso(iso, days) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}
// ---------- Typed or calendar dates ----------
// Every date box in the program can be filled two ways: type it (25-12-2026) or press
// the calendar button. The real date box (type="date") stays hidden behind the typed box
// and always holds the date in program form (2026-12-25), or '' when what was typed is wrong.

// "25-12-2026", "25/12/2026", "25.12.26", "2026-12-25" -> "2026-12-25". Wrong dates -> null.
export function parseTypedDate(text) {
  const t = String(text ?? '').trim();
  let y; let m; let d;
  let p = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (p) [, y, m, d] = p.map(Number);
  else {
    p = t.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2}|\d{4})$/);
    if (!p) return null;
    [, d, m, y] = p.map(Number);
    if (y < 100) y += 2000;
  }
  if (y < 2000 || y > 2100) return null;
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${y}-${pad(m)}-${pad(d)}`;
}
// "2026-12-25" -> "25-12-2026"
export function typedDate(iso) {
  if (!iso) return '';
  const [y, m, d] = iso.split('-');
  return `${d}-${m}-${y}`;
}

const nativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');

function enhanceDate(native) {
  if (native.dataset.enhanced) return;
  native.dataset.enhanced = '1';
  const wrap = document.createElement('span');
  wrap.className = 'datefield';
  const box = document.createElement('input');
  box.type = 'text';
  box.className = 'date-text';
  box.placeholder = 'DD-MM-YYYY';
  box.autocomplete = 'off';
  box.title = 'Type a date like 25-12-2026, or press the calendar button';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'date-btn secondary always';
  btn.title = 'Choose from calendar';
  btn.textContent = '📅';
  const msg = document.createElement('span');
  msg.className = 'date-msg';
  native.replaceWith(wrap);
  wrap.append(box, btn, native, msg);
  native.tabIndex = -1;
  native.classList.add('date-native');

  const showText = () => {
    box.value = typedDate(nativeValue.get.call(native));
    box.classList.remove('bad');
    msg.textContent = '';
  };
  // When a screen sets the date in code (for example "This month"), show it in the typed box too.
  Object.defineProperty(native, 'value', {
    configurable: true,
    get() { return nativeValue.get.call(this); },
    set(v) { nativeValue.set.call(this, v); showText(); },
  });
  const fire = () => native.dispatchEvent(new Event('change', { bubbles: true }));
  // Checks the typed box. Returns true when it holds a correct date (or is empty).
  const check = (final) => {
    const t = box.value.trim();
    if (!t) { nativeValue.set.call(native, ''); box.classList.remove('bad'); msg.textContent = ''; return; }
    const iso = parseTypedDate(t);
    if (iso) {
      const changed = iso !== nativeValue.get.call(native);
      nativeValue.set.call(native, iso);
      box.classList.remove('bad');
      msg.textContent = '';
      if (final) box.value = typedDate(iso);
      if (changed) fire();
    } else {
      nativeValue.set.call(native, '');
      if (final) {
        box.classList.add('bad');
        msg.textContent = 'Wrong date. Type it like 25-12-2026';
      }
    }
  };
  box.addEventListener('input', () => {
    // Only act once something that could be a full date has been typed.
    if (/^\d{1,4}[-/. ]\d{1,2}[-/. ]\d{2,4}$/.test(box.value.trim())) check(false);
  });
  box.addEventListener('blur', () => check(true));
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter') check(true); });
  btn.addEventListener('click', () => {
    try { native.showPicker(); } catch { native.focus(); native.click(); }
  });
  native.addEventListener('change', (e) => { if (e.isTrusted) showText(); });
  showText();
}
export function enhanceDates(root = document) {
  root.querySelectorAll('input[type="date"]:not([data-enhanced])').forEach(enhanceDate);
}

// Reads a date box. Throws a clear message when it is empty or wrong.
export function readDate(sel, label = 'Date') {
  const el = $(sel);
  const v = el ? el.value : '';
  if (!v) throw new ApiError(`${label}: type a correct date, like ${typedDate(today())}, or choose it from the calendar`);
  // A date after today is almost always a typing mistake (for example 2027 instead of 2026).
  if (v > today()) throw new ApiError(`${label} cannot be after today (${typedDate(today())}). Please check the date`);
  return v;
}

// ---------- Back button ----------
// Goes to the screen the user came from. If the program was opened right on this
// screen (nothing to go back to), it goes to `fallback` instead.
let cameFromApp = false;
export function noteNavigation(count) { cameFromApp = count > 1; }
export function backLink(fallback, label = 'Back') {
  return html`<a class="back-link no-print" href="${fallback}" data-back>← ${label}</a>`;
}
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[data-back]');
  if (!a || !cameFromApp) return;
  e.preventDefault();
  history.back();
});

// Reads a "From" and "To" date box. If From is after To, the two boxes are swapped
// so the list still shows that period, and a short note says so.
export function readRange(fromSel = '#from', toSel = '#to') {
  const fromEl = $(fromSel);
  const toEl = $(toSel);
  if (!fromEl.value) throw new ApiError(`From: type a correct date, like ${typedDate(monthStart(today()))}`);
  if (!toEl.value) throw new ApiError(`To: type a correct date, like ${typedDate(today())}`);
  let from = fromEl.value;
  let to = toEl.value;
  if (from > to) {
    [from, to] = [to, from];
    fromEl.value = from;
    toEl.value = to;
    toast(`Dates swapped: showing ${niceDate(from)} to ${niceDate(to)}`);
  }
  return { from, to };
}

// ---------- Messages ----------
let toastTimer = null;
export function toast(message, kind = 'ok') {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.className = `toast ${kind}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, kind === 'error' ? 7000 : 3500);
}
export function showError(err) {
  toast(err instanceof ApiError ? err.message : 'Something went wrong. Please try again.', 'error');
  if (!(err instanceof ApiError)) console.error(err);
}

// Runs an action from a button: disables it while working and shows any error.
export async function act(button, fn) {
  if (button) button.disabled = true;
  try {
    return await fn();
  } catch (err) {
    showError(err);
    return undefined;
  } finally {
    if (button) button.disabled = false;
  }
}

// ---------- Small DOM helpers ----------
export const $ = (sel, root = document) => (typeof sel === 'string' ? root.querySelector(sel) : sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export function val(sel, root) { const el = $(sel, root); return el ? el.value : ''; }

export function go(hash) { location.hash = hash; }

export const STATUS_LABEL = {
  'due today': 'Due today',
  overdue: 'Late',
  'period ended': 'Time finished',
  upcoming: 'Coming',
  returned: 'Returned',
};
export function statusPill(status) {
  const cls = { 'due today': 'warn', overdue: 'bad', 'period ended': 'bad', upcoming: 'muted', open: 'warn', closed: 'good' }[status] || 'muted';
  const label = STATUS_LABEL[status] || (status === 'open' ? 'Running' : status === 'closed' ? 'Finished' : status);
  return html`<span class="pill ${cls}">${label}</span>`;
}

export const RECEIPT_LABEL = {
  cash_sale: 'Cash sale',
  advance: 'Advance',
  installment: 'Installment',
  payoff: 'Early payoff',
  refund: 'Paid back to customer',
  expense_refund: 'Expense refund',
};
