// End-to-end tests: start the real server against a temporary database and
// run the shop's workflows through the HTTP API.
// Money in this file is written in whole shop money and converted with m().
// Installments use simple interest: 4% of the ORIGINAL principal per month.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/index.js';
import { signPayload } from '../server/license.js';

const pair = crypto.generateKeyPairSync('ed25519');
const privatePem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' });
const publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' });

let today = '2026-12-12';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shop-test-'));
let app;
let base;

async function call(method, route, body) {
  const res = await fetch(base + route, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  return { status: res.status, data };
}
const get = (r) => call('GET', r);
const post = (r, b) => call('POST', r, b || {});

function ok(res, msg) {
  assert.equal(res.status, 200, `${msg || ''} -> ${JSON.stringify(res.data)}`);
  return res.data;
}

const m = (whole) => whole * 100;

before(async () => {
  app = createApp({ dataDir, publicKeyPem: publicPem, todayFn: () => today, port: 0 });
  const port = await app.listen();
  base = `http://127.0.0.1:${port}`;
});

after(async () => {
  await app.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

let variantSolar; // "Solar simple": cost 28,000, price 30,000
let variantAc;    // "Solar AC DC": cost 220,000, price 240,000
let variantBulb;  // "Small bulb": cost 8,000, price 10,000
let supplierId;
let customerId;
let saleA;
let saleB;
let saleC;
let saleD;

test('without a license, viewing works but changes are blocked', async () => {
  const status = ok(await get('/api/status'));
  assert.equal(status.license.state, 'missing');
  const blocked = await post('/api/categories', { name: 'Solar' });
  assert.equal(blocked.status, 403);
  assert.equal(ok(await get('/api/home')).today.salesCount, 0);
});

test('a bad license key is rejected and nothing is saved', async () => {
  const res = await post('/api/license', { key: 'SHOP1.abc.def' });
  assert.equal(res.status, 400);
  assert.equal(ok(await get('/api/status')).license.state, 'missing');
});

test('a 5-day trial key unlocks the program', async () => {
  const key = signPayload({ v: 1, shop: 'Test Shop', issued: '2026-12-12', expires: '2026-12-17' }, privatePem);
  const res = ok(await post('/api/license', { key }));
  assert.equal(res.license.state, 'expiring');
  assert.equal(res.license.daysLeft, 5);
});

test('catalog: category, product and varieties with their own prices', async () => {
  const cat = ok(await post('/api/categories', { name: 'Solar' }));
  assert.equal((await post('/api/categories', { name: 'solar' })).status, 400, 'duplicate category rejected');
  const prod = ok(await post('/api/products', { categoryId: cat.id, name: 'Solar Light' }));
  variantSolar = ok(await post('/api/variants', {
    productId: prod.id, name: 'Solar simple', unit: 'piece', supplierCost: m(28000), cashPrice: m(30000),
  })).id;
  variantAc = ok(await post('/api/variants', {
    productId: prod.id, name: 'Solar AC DC', unit: 'set', supplierCost: m(220000), cashPrice: m(240000),
  })).id;
  variantBulb = ok(await post('/api/variants', {
    productId: prod.id, name: 'Small bulb', unit: 'piece', supplierCost: m(8000), cashPrice: m(10000),
  })).id;
  const catalog = ok(await get('/api/catalog'));
  assert.equal(catalog.categories[0].products[0].variants.length, 3);
  assert.equal((await post('/api/variants', { productId: prod.id, name: 'Bad', cashPrice: 0 })).status, 400);
});

test('purchase: stock goes up and the shop owes the supplier the unpaid part', async () => {
  supplierId = ok(await post('/api/suppliers', { name: 'ABC Traders', phone: '0300' })).id;
  ok(await post('/api/purchases', {
    supplierId,
    date: today,
    paidNow: m(10000),
    lines: [
      { variantId: variantSolar, qty: 10, unitCost: m(28000) },
      { variantId: variantAc, qty: 5, unitCost: m(220000) },
    ],
  }), 'purchase');
  const sup = ok(await get(`/api/suppliers/${supplierId}`));
  // 10 x 28,000 + 5 x 220,000 = 1,380,000 total, 10,000 paid now.
  assert.equal(sup.owed, 137000000);
  const cat = ok(await get('/api/catalog')).categories[0];
  const stock = Object.fromEntries(cat.products[0].variants.map((v) => [v.name, v.stock]));
  assert.equal(stock['Solar simple'], 10);
  assert.equal(stock['Solar AC DC'], 5);
});

test('supplier: cannot pay more than owed; a part payment reduces the debt', async () => {
  const sup = ok(await get(`/api/suppliers/${supplierId}`));
  assert.equal((await post(`/api/suppliers/${supplierId}/pay`, { amount: sup.owed + 1, date: today })).status, 400);
  ok(await post(`/api/suppliers/${supplierId}/pay`, { amount: m(1000), date: today, note: 'part payment' }));
  assert.equal(ok(await get(`/api/suppliers/${supplierId}`)).owed, 136900000);
});

test('installment sale: 30,000 item, 10,000 advance, 6 months (4% of 20,000 per month, simple)', async () => {
  customerId = ok(await post('/api/customers', { name: 'Ali Khan', phone: '0333', idCard: '35201-1234567-1' })).id;
  saleA = ok(await post('/api/sales', {
    customerId, date: today, saleType: 'installment',
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }],
    advance: m(10000), months: 6,
  })).id;
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.principal, 2000000);       // 20,000.00
  assert.equal(s.totalToPay, 2480000);      // 24,800.00 = 20,000 + 20,000 x 4% x 6
  assert.equal(s.interest, 480000);
  assert.equal(s.installments.length, 6);
  // Five months of 4,133.33 and the last month takes the 0.02 leftover.
  assert.ok(s.installments.slice(0, 5).every((r) => r.due === 413333));
  assert.equal(s.installments[5].due, 413335);
  assert.equal(s.next.no, 1);
  assert.equal(s.next.amount, 413333);
  assert.equal(s.next.dueDate, '2027-01-12');
  assert.equal(s.balance, 2480000);
  assert.equal(s.paidSoFar, 0);
  assert.equal(s.payoff.monthsUsed, 0);
});

test('sale checks: stock, advance, customer and months are enforced', async () => {
  assert.equal((await post('/api/sales', {
    customerId, date: today, saleType: 'installment',
    lines: [{ variantId: variantSolar, qty: 100, unitPrice: m(30000) }], advance: 0, months: 3,
  })).status, 400, 'not enough stock');
  assert.equal((await post('/api/sales', {
    customerId, date: today, saleType: 'installment',
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }], advance: m(30000), months: 3,
  })).status, 400, 'advance not less than price');
  assert.equal((await post('/api/sales', {
    date: today, saleType: 'installment',
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }], months: 3,
  })).status, 400, 'installment needs a customer');
  assert.equal((await post('/api/sales', {
    customerId, date: today, saleType: 'installment',
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }], months: 61,
  })).status, 400, 'too many months');
  // Nothing from the failed attempts was saved.
  assert.equal(ok(await get('/api/sales?from=2026-01-01&to=2030-12-31')).sales.length, 1);
});

test('short payment of 1,000: month 1 is closed, the 1,000 is spread over the 5 months left (+200 each)', async () => {
  ok(await post(`/api/sales/${saleA}/payments`, { amount: 313333, date: today }));
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.installments[0].status, 'closed');
  for (let i = 1; i < 5; i++) assert.equal(s.installments[i].due, 433333, `month ${i + 1}`);
  assert.equal(s.installments[5].due, 433335, 'month 6 keeps its extra 0.02');
  assert.equal(s.balance, 2166667);
  assert.equal(s.paidSoFar, 313333);
});

test('exact month, then an extra 1,000 comes off the remaining months (-333/-333/-334 across 3)', async () => {
  ok(await post(`/api/sales/${saleA}/payments`, { amount: 433333, date: today }));
  const res = ok(await post(`/api/sales/${saleA}/payments`, { amount: 533333, date: today }));
  assert.equal(res.refund, 0);
  const s = ok(await get(`/api/sales/${saleA}`));
  const open = s.installments.filter((r) => r.status === 'open');
  assert.equal(open.length, 3);
  assert.equal(open.reduce((a, r) => a + r.due, 0), 1200001);
  assert.equal(s.balance, 1200001);
  assert.equal(s.paidSoFar, 1279999);
});

test('extension by 1 month recalculates the whole agreement from the original 20,000 for 7 months', async () => {
  const before = ok(await get(`/api/sales/${saleA}`));
  const res = ok(await post(`/api/sales/${saleA}/extend`, { extraMonths: 1, date: today }));
  assert.equal(res.months, 7);
  assert.equal(res.totalToPay, 2560000);     // 20,000 + 20,000 x 4% x 7
  assert.equal(res.change, 2560000 - before.totalToPay);
  assert.equal(res.balance, 2560000 - 1279999);
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.months, 7);
  assert.equal(s.installments.length, 7);
  assert.equal(s.installments[6].dueDate, '2027-07-12');
  // Remaining months (due minus paid) must add up to the balance: new total minus everything paid.
  assert.equal(s.installments.reduce((a, r) => a + (r.due - r.paid), 0), 2560000 - 1279999);
  assert.equal(s.balance, 1280001);
  // Paid months are never changed by an extension.
  assert.equal(s.installments[0].due, 313333);
  assert.equal(s.installments[1].due, 433333);
  assert.equal(s.installments[2].due, 433333);
});

test('early payoff after 3 months: 4% only for the 3 months used, customer pays the difference', async () => {
  const fig = ok(await post(`/api/sales/${saleA}/payoff`, { date: '2027-01-20' }));
  assert.equal(fig.monthsUsed, 3);
  assert.equal(fig.entitledTotal, 2240000);  // 20,000 + 20,000 x 4% x 3
  assert.equal(fig.amountDue, 2240000 - 1279999); // 960,001 to pay now
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.status, 'closed');
  assert.equal(s.balance, 0);
  assert.equal(s.totalToPay, 2240000);
  assert.equal(s.receipts.at(-1).kind, 'payoff');
  assert.equal((await post(`/api/sales/${saleA}/payments`, { amount: m(10), date: today })).status, 400);
  assert.equal((await post(`/api/sales/${saleA}/extend`, { extraMonths: 1, date: today })).status, 400, 'nothing to extend');
});

test('cash sale: paid at once, stock goes down, no installments', async () => {
  saleB = ok(await post('/api/sales', {
    date: today, saleType: 'cash',
    lines: [{ variantId: variantAc, qty: 2, unitPrice: m(240000) }],
  }), 'cash sale').id;
  const s = ok(await get(`/api/sales/${saleB}`));
  assert.equal(s.cashTotal, 48000000);
  assert.equal(s.costTotal, 44000000);
  assert.equal(s.receipts[0].kind, 'cash_sale');
  assert.equal(s.installments.length, 0);
  assert.equal((await post(`/api/sales/${saleB}/payments`, { amount: m(1), date: today })).status, 400);
});

test('expense is recorded and must be more than zero', async () => {
  ok(await post('/api/expenses', { date: today, title: 'Shop rent', category: 'Rent', amount: m(5000) }));
  assert.equal((await post('/api/expenses', { date: today, title: 'Bad', amount: 0 })).status, 400);
});

test('daily report for today adds up: profit, cash, expenses, stock and debts', async () => {
  const r = ok(await get(`/api/reports?from=${today}&to=${today}`)).summary;
  assert.equal(r.salesCount, 2);
  assert.equal(r.cashSalesValue, 48000000);
  // Installment value is the current total after the payoff (2,240,000) plus the advance.
  assert.equal(r.installmentSalesValue, 2240000 + 1000000);
  // Profit dated today: installment sale 1,000,000 + 2,480,000 - 2,800,000 = 680,000,
  // plus the extension change 80,000. Cash sale: 48,000,000 - 44,000,000 = 4,000,000.
  // The payoff adjustment is dated 2027-01-20, so it is not in today's report.
  assert.equal(r.profit, 680000 + (2560000 - 2480000) + 4000000);
  assert.equal(r.advances, 1000000);
  assert.equal(r.cashIn, 1000000 + 1279999 + 48000000);
  assert.equal(r.refunds, 0);
  assert.equal(r.expenses, 500000);
  assert.equal(r.stockBoughtPaid, 1000000);
  assert.equal(r.stockBoughtTotal, 138000000);
  assert.equal(r.supplierPaid, 100000);
  assert.equal(r.netCash, (1000000 + 1279999 + 48000000) - 500000 - 1000000 - 100000);
  assert.equal(r.receivables, 0);
  assert.equal(r.stockAtCost, 9 * 2800000 + 3 * 22000000);
  assert.equal(r.supplierOwed, 136900000);
});

test('full-range profit: installment ends at advance + final total - cost, plus cash sale', async () => {
  const r = ok(await get('/api/reports?from=2026-01-01&to=2027-12-31')).summary;
  // Installment: 1,000,000 + 2,240,000 - 2,800,000 = 440,000 (after payoff). Cash: 4,000,000.
  assert.equal(r.profit, 440000 + 4000000);
});

test('early payoff refund: paid 1,050,000 at once, pays off after 1 month, gets 10,000 back in cash', async () => {
  ok(await post('/api/purchases', {
    supplierId,
    date: today,
    paidNow: m(4000),
    lines: [{ variantId: variantBulb, qty: 5, unitCost: m(8000) }],
  }), 'bulb purchase');
  saleD = ok(await post('/api/sales', {
    customerId, date: today, saleType: 'installment',
    lines: [{ variantId: variantBulb, qty: 1, unitPrice: m(10000) }],
    advance: 0, months: 2,
  })).id;
  let s = ok(await get(`/api/sales/${saleD}`));
  assert.equal(s.totalToPay, 1080000);      // 10,000 + 10,000 x 4% x 2
  assert.deepEqual(s.installments.map((r) => r.due), [540000, 540000]);

  const pay = ok(await post(`/api/sales/${saleD}/payments`, { amount: 1050000, date: today }));
  assert.equal(pay.refund, 0, 'extra goes to the remaining month, not refunded yet');
  s = ok(await get(`/api/sales/${saleD}`));
  assert.equal(s.installments[0].status, 'closed');
  assert.equal(s.installments[1].due, 30000);
  assert.equal(s.balance, 30000);

  const fig = ok(await post(`/api/sales/${saleD}/payoff`, { date: '2027-01-20' }));
  assert.equal(fig.monthsUsed, 1);
  assert.equal(fig.entitledTotal, 1040000); // 10,000 + 10,000 x 4% x 1
  assert.equal(fig.amountDue, -10000);       // negative = refund
  s = ok(await get(`/api/sales/${saleD}`));
  assert.equal(s.balance, 0);
  assert.equal(s.receipts.at(-1).kind, 'refund');
  assert.equal(s.receipts.at(-1).amount, -10000);
  const rr = ok(await get('/api/reports?from=2027-01-20&to=2027-01-20')).summary;
  assert.equal(rr.refunds, 10000);
});

test('installment due on 1 Dec: due today, then overdue; closed sales are not listed', async () => {
  saleC = ok(await post('/api/sales', {
    customerId, date: '2026-11-01', saleType: 'installment',
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }], months: 3,
  })).id;
  const s = ok(await get(`/api/sales/${saleC}`));
  assert.equal(s.totalToPay, 3360000);       // 30,000 + 30,000 x 4% x 3
  assert.equal(s.installments[0].dueDate, '2026-12-01');
  assert.equal(s.next.amount, 1120000);

  const dueDay = ok(await get('/api/due?date=2026-12-01'));
  const row = dueDay.items.find((i) => i.saleId === saleC);
  assert.equal(row.status, 'due today');
  assert.equal(row.amountDue, 1120000);
  assert.equal(dueDay.dueToday.length, 1);

  const later = ok(await get('/api/due?date=2026-12-20'));
  assert.equal(later.items.find((i) => i.saleId === saleC).status, 'overdue');
  assert.equal(later.overdue.length, 1);
  assert.ok(!later.items.some((i) => i.saleId === saleA), 'paid-off sale is not listed');
  assert.ok(!later.items.some((i) => i.saleId === saleD), 'refunded and closed sale is not listed');
});

test('sale list shows every sale in the range, newest first', async () => {
  const list = ok(await get('/api/sales?from=2026-01-01&to=2030-12-31')).sales;
  assert.equal(list.length, 4);
  assert.ok(list[0].sale_date >= list[3].sale_date);
});

test('manual backup creates a file', async () => {
  const b = ok(await post('/api/backup', {}));
  assert.ok(fs.existsSync(b.file));
  assert.ok(fs.statSync(b.file).size > 0);
});

test('expired license: viewing still works, changes are blocked, a new key unlocks', async () => {
  today = '2027-02-05';
  const blocked = await post('/api/categories', { name: 'Blocked' });
  assert.equal(blocked.status, 403);
  assert.match(blocked.data.error, /expired/);
  assert.equal((await get(`/api/sales/${saleA}`)).status, 200);
  assert.equal(ok(await get('/api/status')).license.state, 'expired');

  const lifetime = signPayload({ v: 1, shop: 'Test Shop', issued: '2027-02-05', expires: null }, privatePem);
  assert.equal(ok(await post('/api/license', { key: lifetime })).license.state, 'valid');
  ok(await post('/api/categories', { name: 'Accessories' }), 'writing works again');
  today = '2026-12-12';
});

test('setting the computer date back is detected and blocks changes', async () => {
  today = '2026-01-01';
  const res = await post('/api/categories', { name: 'Back in time' });
  assert.equal(res.status, 403);
  assert.match(res.data.error, /earlier than the last date/);
  today = '2027-02-05';
});
