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
  app = createApp({ machineCode: () => 'TEST-PC', dataDir, publicKeyPem: publicPem, todayFn: () => today, port: 0 });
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

test('a key made for another computer is refused and nothing is saved', async () => {
  const key = signPayload({ v: 1, machine: 'OTHER-PC', shop: 'Test Shop', issued: '2026-12-12', expires: null }, privatePem);
  const res = await post('/api/license', { key });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /not for this computer/);
  const status = ok(await get('/api/status'));
  assert.equal(status.license.state, 'missing');
  assert.equal(status.machineCode, 'TEST-PC');
  // The database layer refuses too, even without the first check.
  assert.throws(() => app.store.addCategory({ name: 'Sneaky' }), /license key/);
});

test('a 5-day trial key unlocks the program', async () => {
  const key = signPayload({ v: 1, machine: 'TEST-PC', shop: 'Test Shop', issued: '2026-12-12', expires: '2026-12-17' }, privatePem);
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
  supplierId = ok(await post('/api/suppliers', { name: 'ABC Traders', phone: '0300-1234567' })).id;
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
  customerId = ok(await post('/api/customers', { name: 'Ali Khan', phone: '0333-7654321', idCard: '35201-1234567-1' })).id;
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
  assert.equal(s.payoff.monthsUsed, 1, 'closing before month 1 is paid still counts month 1');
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

test('short payment of 1,000: month 1 is closed, the 1,000 is added to month 2 only', async () => {
  ok(await post(`/api/sales/${saleA}/payments`, { amount: 313333, date: today }));
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.installments[0].status, 'closed');
  assert.equal(s.installments[1].due, 513333, 'month 2 = 4,133.33 + 1,000');
  for (let i = 2; i < 5; i++) assert.equal(s.installments[i].due, 413333, `month ${i + 1} not changed`);
  assert.equal(s.installments[5].due, 413335, 'month 6 not changed');
  assert.equal(s.balance, 2166667);
  assert.equal(s.paidSoFar, 313333);
});

test('month 2 paid exactly, then 1,000 extra in month 3 comes off month 4 only', async () => {
  ok(await post(`/api/sales/${saleA}/payments`, { amount: 513333, date: today }));
  const res = ok(await post(`/api/sales/${saleA}/payments`, { amount: 513333, date: today }));
  assert.equal(res.refund, 0);
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.installments[2].received, 513333, 'month 3 shows the money actually paid');
  const open = s.installments.filter((r) => r.status === 'open');
  assert.deepEqual(open.map((r) => r.due), [313333, 413333, 413335], 'only month 4 went down');
  assert.equal(s.balance, 1140001);
  assert.equal(s.paidSoFar, 1339999);
});

test('extension by 1 month recalculates the whole agreement from the original 20,000 for 7 months', async () => {
  const before = ok(await get(`/api/sales/${saleA}`));
  const res = ok(await post(`/api/sales/${saleA}/extend`, { extraMonths: 1, date: today }));
  assert.equal(res.months, 7);
  assert.equal(res.totalToPay, 2560000);     // 20,000 + 20,000 x 4% x 7
  assert.equal(res.change, 2560000 - before.totalToPay);
  assert.equal(res.balance, 2560000 - 1339999);
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.months, 7);
  assert.equal(s.installments.length, 7);
  assert.equal(s.installments[6].dueDate, '2027-07-12');
  // Remaining months (due minus paid) must add up to the balance: new total minus everything paid.
  assert.equal(s.installments.reduce((a, r) => a + (r.due - r.paid), 0), 2560000 - 1339999);
  assert.equal(s.balance, 1220001);
  // Paid months are never changed by an extension.
  assert.equal(s.installments[0].due, 313333);
  assert.equal(s.installments[1].due, 513333);
  assert.equal(s.installments[2].due, 413333);
});

test('early payoff in month 4 (3 months paid): 4% for 4 months, customer pays the difference', async () => {
  const fig = ok(await post(`/api/sales/${saleA}/payoff`, { date: '2027-01-20' }));
  assert.equal(fig.monthsUsed, 4);
  assert.equal(fig.entitledTotal, 2320000);  // 20,000 + 20,000 x 4% x 4
  assert.equal(fig.amountDue, 2320000 - 1339999); // 9,800.01 to pay now
  const s = ok(await get(`/api/sales/${saleA}`));
  assert.equal(s.status, 'closed');
  assert.equal(s.balance, 0);
  assert.equal(s.totalToPay, 2320000);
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
  // Installment value is the current total after the payoff (2,320,000) plus the advance.
  assert.equal(r.installmentSalesValue, 2320000 + 1000000);
  // Profit of today's sales: installment sale 1,000,000 + 2,480,000 - 2,800,000 = 680,000,
  // plus the extension change 80,000, minus the early payoff change (2,560,000 -> 2,320,000).
  // The payoff was on 2027-01-20, but its profit change belongs to the sale day (today).
  // Cash sale: 48,000,000 - 44,000,000 = 4,000,000.
  assert.equal(r.profit, 680000 + (2560000 - 2480000) - (2560000 - 2320000) + 4000000);
  assert.equal(r.advances, 1000000);
  assert.equal(r.cashIn, 1000000 + 1339999 + 48000000);
  assert.equal(r.refunds, 0);
  assert.equal(r.expenses, 500000);
  assert.equal(r.netProfit, r.profit - 500000, 'profit after expenses takes off the 5,000 expense');
  assert.equal(r.stockBoughtPaid, 1000000);
  assert.equal(r.stockBoughtTotal, 138000000);
  assert.equal(r.supplierPaid, 100000);
  assert.equal(r.netCash, (1000000 + 1339999 + 48000000) - 500000 - 1000000 - 100000);
  assert.equal(r.receivables, 0);
  assert.equal(r.stockAtCost, 9 * 2800000 + 3 * 22000000);
  assert.equal(r.supplierOwed, 136900000);
});

test('full-range profit: installment ends at advance + final total - cost, plus cash sale', async () => {
  const r = ok(await get('/api/reports?from=2026-01-01&to=2027-12-31')).summary;
  // Installment: 1,000,000 + 2,320,000 - 2,800,000 = 520,000 (after payoff). Cash: 4,000,000.
  assert.equal(r.profit, 520000 + 4000000);
});

test('installment sale with a typed total: the % follows it and is used later', async () => {
  const vid = await newInstallmentItem('Own rate item'); // price 12,000, cost 9,000
  // 12,000 - 2,000 advance = 10,000 for 6 months, typed as 13,050: 3,050 / 60,000 = 5.08%.
  const id = ok(await post('/api/sales', {
    customerId, date: '2031-04-01', saleType: 'installment', advance: m(2000), months: 6,
    ratePercent: 4, totalToPay: m(13050), lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }],
  })).id;
  let s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.ratePercent, 5.08);
  assert.equal(s.totalToPay, m(13050));
  assert.equal(s.totalAdjust, m(2)); // 5.08% gives 13,048, so 2 rounding
  assert.equal(s.interest, m(3050));
  assert.equal(s.installments.reduce((a, r) => a + r.due, 0), m(13050));
  // Profit at sale time: 2,000 + 13,050 - 9,000.
  let r = ok(await get('/api/reports?from=2031-04-01&to=2031-04-01')).summary;
  assert.equal(r.profit, m(6050));
  // Pay everything now in month 1: 10,000 + 5.08% x 1 + 2 = 10,510.
  assert.equal(s.payoff.entitledTotal, m(10510));
  // More time with charge: 8 months at 5.08% + 2 = 14,066.
  ok(await post(`/api/sales/${id}/extend`, { extraMonths: 2, withCharge: true, date: '2031-04-02' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.totalToPay, m(14066));
  // Fewer months back to 6: 13,050 again.
  ok(await post(`/api/sales/${id}/shorten`, { fewerMonths: 2, date: '2031-04-03' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.totalToPay, m(13050));
  // Close early: 10,510.
  ok(await post(`/api/sales/${id}/payoff`, { date: '2031-04-04' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.totalToPay, m(10510));
  assert.equal(s.chargedMonths, 1);
  assert.equal(s.moneyPaid, m(2000 + 10510));
  r = ok(await get('/api/reports?from=2031-04-01&to=2031-04-04')).summary;
  assert.equal(r.profit, m(2000 + 10510 - 9000));
});

test('installment sale with a chosen % and no typed total keeps that %', async () => {
  const vid = await newInstallmentItem('Five pct item');
  const id = ok(await post('/api/sales', {
    customerId, date: '2031-04-06', saleType: 'installment', advance: m(2000), months: 6,
    ratePercent: 5, lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }],
  })).id;
  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.ratePercent, 5);
  assert.equal(s.totalToPay, m(13000));
  assert.equal(s.totalAdjust, 0);
});

test('cash sale price can be changed for a customer, but not below the supplier price', async () => {
  const vid = await newInstallmentItem('Cash price item'); // price 12,000, cost 9,000
  const line = [{ variantId: vid, qty: 1, unitPrice: m(12000) }];
  // Lower to 11,500: saved, profit 2,500, money received 11,500.
  const id = ok(await post('/api/sales', { date: '2031-04-07', saleType: 'cash', totalPrice: m(11500), lines: line })).id;
  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.cashTotal, m(11500));
  assert.equal(s.moneyPaid, m(11500));
  const r = ok(await get('/api/reports?from=2031-04-07&to=2031-04-07')).summary;
  assert.equal(r.profit, m(2500));
  // Higher is fine too.
  const up = ok(await post('/api/sales', { date: '2031-04-07', saleType: 'cash', totalPrice: m(12300), lines: line })).id;
  assert.equal(ok(await get(`/api/sales/${up}`)).cashTotal, m(12300));
  // Equal to the supplier price is allowed, below it is refused.
  ok(await post('/api/sales', { date: '2031-04-07', saleType: 'cash', totalPrice: m(9000), lines: line }));
  let res = await post('/api/sales', { date: '2031-04-07', saleType: 'cash', totalPrice: m(8999), lines: line });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /supplier price/);
  // Lowering the item price itself below cost is refused too.
  res = await post('/api/sales', { date: '2031-04-07', saleType: 'cash', lines: [{ variantId: vid, qty: 1, unitPrice: m(8000) }] });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /supplier price/);
});

test('installment sale: wrong % or a total below the remaining amount is refused', async () => {
  const vid = await newInstallmentItem('Bad rate item');
  const base = { customerId, date: '2031-04-05', saleType: 'installment', advance: m(2000), months: 6, lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }] };
  let res = await post('/api/sales', { ...base, ratePercent: 60 });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /Commission/);
  res = await post('/api/sales', { ...base, totalToPay: m(9000) });
  assert.equal(res.status, 400);
  assert.match(res.data.error, /less than the remaining/);
  // Without a % the usual 4% is used.
  const id = ok(await post('/api/sales', base)).id;
  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.ratePercent, 4);
  assert.equal(s.totalToPay, m(12400));
});

test('a returned sale is not counted in sales totals, and is marked in the report list', async () => {
  const before = ok(await get('/api/reports?from=2031-03-01&to=2031-03-01')).summary;
  assert.equal(before.salesCount, 0);
  const vid = (await newInstallmentItem('Return check item'));
  const id = ok(await post('/api/sales', { date: '2031-03-01', saleType: 'cash', lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }] })).id;
  let r = ok(await get('/api/reports?from=2031-03-01&to=2031-03-01'));
  assert.equal(r.summary.salesCount, 1);
  assert.equal(r.summary.cashSalesValue, m(12000));
  ok(await post(`/api/sales/${id}/return`, { date: '2031-03-01' }));
  r = ok(await get('/api/reports?from=2031-03-01&to=2031-03-01'));
  assert.equal(r.summary.salesCount, 0);
  assert.equal(r.summary.returnedCount, 1);
  assert.equal(r.summary.cashSalesValue, 0);
  assert.equal(r.summary.profit, 0);
  assert.equal(r.sales[0].returned_on, '2031-03-01');
});

test('reversed dates (From after To) give the same report, sales and expenses as the right order', async () => {
  const pick = async (from, to) => ({
    report: ok(await get(`/api/reports?from=${from}&to=${to}`)),
    sales: ok(await get(`/api/sales?from=${from}&to=${to}`)).sales,
    expenses: ok(await get(`/api/expenses?from=${from}&to=${to}`)).expenses,
  });
  const right = await pick('2026-01-01', '2027-12-31');
  const reversed = await pick('2027-12-31', '2026-01-01');
  assert.ok(right.report.summary.salesCount > 0, 'the period has sales');
  assert.ok(right.expenses.length > 0, 'the period has expenses');
  assert.deepEqual(reversed, right);
});

test('early payoff refund: 3-month plan, paid 1,090,000 in month 1, closes in month 2, gets 10,000 back', async () => {
  ok(await post('/api/purchases', {
    supplierId,
    date: today,
    paidNow: m(4000),
    lines: [{ variantId: variantBulb, qty: 5, unitCost: m(8000) }],
  }), 'bulb purchase');
  saleD = ok(await post('/api/sales', {
    customerId, date: today, saleType: 'installment',
    lines: [{ variantId: variantBulb, qty: 1, unitPrice: m(10000) }],
    advance: 0, months: 3,
  })).id;
  let s = ok(await get(`/api/sales/${saleD}`));
  assert.equal(s.totalToPay, 1120000);      // 10,000 + 10,000 x 4% x 3

  const pay = ok(await post(`/api/sales/${saleD}/payments`, { amount: 1090000, date: today }));
  assert.equal(pay.refund, 0, 'extra goes to the remaining months, not refunded yet');
  s = ok(await get(`/api/sales/${saleD}`));
  assert.equal(s.installments[0].status, 'closed');
  assert.equal(s.balance, 30000);

  const fig = ok(await post(`/api/sales/${saleD}/payoff`, { date: '2027-01-20' }));
  assert.equal(fig.monthsUsed, 2);
  assert.equal(fig.entitledTotal, 1080000); // 10,000 + 10,000 x 4% x 2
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
  // Today is after 1 Dec and month 1 was not paid, so its money is now in month 2.
  assert.equal(s.installments[0].moved, 1120000);
  assert.equal(s.next.amount, 2240000);
  assert.equal(s.lateNow.amount, 1120000);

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

  // Two months late (1 Dec and 1 Jan unpaid): "to pay now" is both months, not just one.
  const twoLate = ok(await get('/api/due?date=2027-01-15')).items.find((i) => i.saleId === saleC);
  assert.equal(twoLate.lateMonths, 2);
  assert.equal(twoLate.amountDue, 2240000);
  assert.equal(twoLate.balance, 3360000);
});

test('sale list shows every sale in the range, newest first', async () => {
  const list = ok(await get('/api/sales?from=2026-01-01&to=2030-12-31')).sales;
  assert.equal(list.length, 4);
  assert.ok(list[0].sale_date >= list[3].sale_date);
});

test('stock must have a supplier; supplier price becomes the average cost of stock', async () => {
  const stockOf = async () => ok(await get('/api/sellable')).variants.find((v) => v.id === variantBulb);
  const before = await stockOf();
  const line = [{ variantId: variantBulb, qty: 4, unitCost: m(8000) }];
  const r = await post('/api/purchases', { date: today, paidNow: m(32000), lines: line });
  assert.equal(r.status, 400, 'no supplier is refused, even if paid in full');
  assert.match(r.data.error, /supplier/i);
  assert.equal((await stockOf()).stock, before.stock, 'a refused purchase adds no stock');

  // Average cost: a new variety bought from two suppliers at different prices.
  const cat = ok(await post('/api/categories', { name: 'Avg Test' })).id;
  const prod = ok(await post('/api/products', { categoryId: cat, name: 'Avg Fan' })).id;
  const vid = ok(await post('/api/variants', { productId: prod, name: 'Standard', unit: 'piece', supplierCost: m(1000), cashPrice: m(2000) })).id;
  const sA = ok(await post('/api/suppliers', { name: 'Avg A', phone: '0311-0000001' })).id;
  const sB = ok(await post('/api/suppliers', { name: 'Avg B', phone: '0311-0000002' })).id;
  ok(await post('/api/purchases', { supplierId: sA, date: today, paidNow: 0, lines: [{ variantId: vid, qty: 2, unitCost: m(1000) }] }));
  ok(await post('/api/purchases', { supplierId: sB, date: today, paidNow: 0, lines: [{ variantId: vid, qty: 3, unitCost: m(1500) }] }));
  const v = ok(await get('/api/sellable')).variants.find((x) => x.id === vid);
  assert.equal(v.stock, 5);
  assert.equal(v.supplier_cost, m(1300), '(2 x 1,000 + 3 x 1,500) / 5 = 1,300');
  assert.equal(ok(await get(`/api/suppliers/${sA}`)).owed, m(2000), 'each supplier is owed at its own price');
  assert.equal(ok(await get(`/api/suppliers/${sB}`)).owed, m(4500));
});

test('fix a wrong stock entry: price typo fixed, stock, average cost and supplier bill follow', async () => {
  const cat = ok(await post('/api/categories', { name: 'Fix Test' })).id;
  const prod = ok(await post('/api/products', { categoryId: cat, name: 'Fix Cooler' })).id;
  const vid = ok(await post('/api/variants', { productId: prod, name: 'Standard', supplierCost: 0, cashPrice: m(8000) })).id;
  const sup = ok(await post('/api/suppliers', { name: 'Fix Supplier', phone: '0311-0000101' })).id;
  const entries = async () => ok(await get(`/api/products/${prod}/purchases`)).purchases;
  const variant = async () => ok(await get('/api/sellable')).variants.find((x) => x.id === vid);
  const owed = async () => ok(await get(`/api/suppliers/${sup}`)).owed;
  // The real mistake: 2 typed at 50,900 instead of 5,090 (paid 10,000), then 6 at 5,090 on credit.
  ok(await post('/api/purchases', { supplierId: sup, date: today, paidNow: m(10000), lines: [{ variantId: vid, qty: 2, unitCost: m(50900) }] }));
  ok(await post('/api/purchases', { supplierId: sup, date: today, paidNow: 0, lines: [{ variantId: vid, qty: 6, unitCost: m(5090) }] }));
  assert.equal(await owed(), m(101800 + 30540 - 10000));
  const typo = (await entries()).find((x) => x.unit_cost === m(50900));
  const r = ok(await put(`/api/purchase-items/${typo.item_id}`, { unitCost: m(5090) }));
  assert.equal(r.moneyBack, 0);
  assert.equal(await owed(), m(8 * 5090 - 10000), 'bill is now 40,720 minus the 10,000 paid');
  assert.equal((await variant()).stock, 8);
  assert.equal((await variant()).supplier_cost, m(5090), 'all 8 now cost 5,090 each');
  // Fewer units: 6 -> 4. Stock and bill go down.
  const six = (await entries()).find((x) => x.qty === 6);
  ok(await put(`/api/purchase-items/${six.item_id}`, { qty: 4 }));
  assert.equal((await variant()).stock, 6);
  assert.equal(await owed(), m(6 * 5090 - 10000));
  assert.equal((await put(`/api/purchase-items/${six.item_id}`, { qty: 4 })).status, 400, 'nothing changed is refused');
  assert.equal((await put(`/api/purchase-items/${six.item_id}`, { qty: 0 })).status, 400, 'units must be 1 or more (use Delete)');
  // Date can be changed too.
  ok(await put(`/api/purchase-items/${six.item_id}`, { date: '2026-12-01' }));
  assert.equal((await entries()).find((x) => x.item_id === six.item_id).purchase_date, '2026-12-01');
  // Sell 5 of the 6: the 4-unit entry cannot go below what was sold from the shop.
  ok(await post('/api/sales', { date: today, saleType: 'cash', lines: [{ variantId: vid, qty: 5, unitPrice: m(8000) }] }));
  assert.equal((await variant()).stock, 1);
  const tooLow = await put(`/api/purchase-items/${six.item_id}`, { qty: 2 });
  assert.equal(tooLow.status, 400);
  assert.match(tooLow.data.error, /lowest you can set this entry to is 3/);
  assert.equal((await del(`/api/purchase-items/${six.item_id}`)).status, 400, 'cannot delete sold stock');
  assert.equal((await variant()).stock, 1, 'nothing changed after refused edits');
});

test('entry made cheaper than what was paid: supplier gives the extra back (15 for 150, paid 50, now 45)', async () => {
  const cat = ok(await post('/api/categories', { name: 'Refund Test' })).id;
  const prod = ok(await post('/api/products', { categoryId: cat, name: 'Refund Iron' })).id;
  const vid = ok(await post('/api/variants', { productId: prod, name: 'Standard', supplierCost: 0, cashPrice: m(20) })).id;
  const sup = ok(await post('/api/suppliers', { name: 'Refund Supplier', phone: '0311-0000102' })).id;
  const day = '2029-03-10';
  ok(await post('/api/purchases', { supplierId: sup, date: day, paidNow: m(50), lines: [{ variantId: vid, qty: 15, unitCost: m(10) }] }));
  let s = ok(await get(`/api/suppliers/${sup}`));
  assert.equal(s.owed, m(100));
  const [entry] = ok(await get(`/api/products/${prod}/purchases`)).purchases;
  const r = ok(await put(`/api/purchase-items/${entry.item_id}`, { unitCost: m(3) }));
  assert.equal(r.total, m(45));
  assert.equal(r.moneyBack, m(5), 'paid 50, bill is 45: supplier gives 5 back');
  assert.equal(r.owed, 0);
  s = ok(await get(`/api/suppliers/${sup}`));
  assert.equal(s.owed, 0);
  assert.equal(s.purchases[0].total, m(45));
  assert.equal(s.purchases[0].paid_now, m(45));
  assert.equal(s.payments.reduce((a, p) => a + p.amount, 0), 0, '+5 kept as paid, -5 money back');
  assert.ok(s.payments.some((p) => p.amount === -m(5) && /Money back/.test(p.note)));
  // Cash: on the buying day 50 went out; the 5 back is dated the day the entry was fixed.
  const rep = ok(await get(`/api/reports?from=${day}&to=${day}`)).summary;
  assert.equal(rep.stockBoughtPaid + rep.supplierPaid, m(50));
  assert.equal(s.payments.find((p) => p.amount < 0).pay_date, today);
  // Paying is now refused: nothing is owed.
  assert.equal((await post(`/api/suppliers/${sup}/pay`, { amount: m(1), date: day })).status, 400);
});

test('entry made cheaper while the supplier has other unpaid bills: the extra pays those bills, no cash back', async () => {
  const cat = ok(await post('/api/categories', { name: 'Offset Test' })).id;
  const prod = ok(await post('/api/products', { categoryId: cat, name: 'Offset Fan' })).id;
  const vid = ok(await post('/api/variants', { productId: prod, name: 'Standard', supplierCost: 0, cashPrice: m(200) })).id;
  const sup = ok(await post('/api/suppliers', { name: 'Offset Supplier', phone: '0311-0000103' })).id;
  ok(await post('/api/purchases', { supplierId: sup, date: today, paidNow: m(50), lines: [{ variantId: vid, qty: 15, unitCost: m(10) }] }));
  ok(await post('/api/purchases', { supplierId: sup, date: today, paidNow: 0, lines: [{ variantId: vid, qty: 1, unitCost: m(100) }] }));
  assert.equal(ok(await get(`/api/suppliers/${sup}`)).owed, m(200));
  const first = ok(await get(`/api/products/${prod}/purchases`)).purchases.find((x) => x.qty === 15);
  const r = ok(await put(`/api/purchase-items/${first.item_id}`, { unitCost: m(3) }));
  assert.equal(r.moneyBack, 0);
  assert.equal(r.owed, m(45 + 100 - 50), 'bill 145, paid 50: owes 95');
});

test('delete a stock entry: stock and bill go down; money paid on it comes back if nothing else is owed', async () => {
  const cat = ok(await post('/api/categories', { name: 'Delete Entry Test' })).id;
  const prod = ok(await post('/api/products', { categoryId: cat, name: 'Delete Kettle' })).id;
  const vid = ok(await post('/api/variants', { productId: prod, name: 'Standard', supplierCost: 0, cashPrice: m(3000) })).id;
  const sup = ok(await post('/api/suppliers', { name: 'Delete Supplier', phone: '0311-0000104' })).id;
  ok(await post('/api/purchases', { supplierId: sup, date: today, paidNow: m(500), lines: [{ variantId: vid, qty: 2, unitCost: m(1000) }] }));
  ok(await post('/api/purchases', { supplierId: sup, date: today, paidNow: 0, lines: [{ variantId: vid, qty: 3, unitCost: m(2000) }] }));
  const variant = async () => ok(await get('/api/sellable')).variants.find((x) => x.id === vid);
  assert.equal((await variant()).supplier_cost, m(1600), '(2 x 1,000 + 3 x 2,000) / 5');
  const list = ok(await get(`/api/products/${prod}/purchases`)).purchases;
  const r1 = ok(await del(`/api/purchase-items/${list.find((x) => x.qty === 3).item_id}`));
  assert.equal(r1.moneyBack, 0);
  assert.equal((await variant()).stock, 2);
  assert.equal((await variant()).supplier_cost, m(1000), 'only the 1,000 ones are left');
  assert.equal(ok(await get(`/api/suppliers/${sup}`)).owed, m(1500));
  const r2 = ok(await del(`/api/purchase-items/${list.find((x) => x.qty === 2).item_id}`));
  assert.equal(r2.moneyBack, m(500), 'the 500 paid comes back');
  assert.equal((await variant()).stock, 0);
  const s = ok(await get(`/api/suppliers/${sup}`));
  assert.equal(s.owed, 0);
  assert.equal(s.purchases.length, 0);
  assert.equal(ok(await get(`/api/products/${prod}/purchases`)).purchases.length, 0);
  assert.equal((await del('/api/purchase-items/999999')).status, 400);
});

test('delete product: refused while in stock; never-used product removed; one with history hidden for good', async () => {
  const cat = ok(await post('/api/categories', { name: 'Delete Product Test' })).id;
  const fresh = ok(await post('/api/products', { categoryId: cat, name: 'Never Used' })).id;
  ok(await post('/api/variants', { productId: fresh, name: 'Standard', cashPrice: m(100) }));
  const used = ok(await post('/api/products', { categoryId: cat, name: 'Sold Once' })).id;
  const vid = ok(await post('/api/variants', { productId: used, name: 'Standard', cashPrice: m(500) })).id;
  const sup = ok(await post('/api/suppliers', { name: 'Product Del Supplier', phone: '0311-0000105' })).id;
  ok(await post('/api/purchases', { supplierId: sup, date: today, paidNow: 0, lines: [{ variantId: vid, qty: 2, unitCost: m(300) }] }));
  const sale = ok(await post('/api/sales', { date: today, saleType: 'cash', lines: [{ variantId: vid, qty: 1, unitPrice: m(500) }] })).id;
  const inStock = await del(`/api/products/${used}`);
  assert.equal(inStock.status, 400);
  assert.match(inStock.data.error, /1 still in the shop/);
  ok(await del(`/api/products/${fresh}`));
  // Remove the last 1 by fixing the entry to 1 unit, then delete.
  const [entry] = ok(await get(`/api/products/${used}/purchases`)).purchases;
  ok(await put(`/api/purchase-items/${entry.item_id}`, { qty: 1 }));
  ok(await del(`/api/products/${used}`));
  const cats = ok(await get('/api/catalog')).categories;
  assert.equal(cats.find((c) => c.id === cat).products.length, 0, 'both gone from Products');
  assert.ok(!ok(await get('/api/sellable')).variants.some((v) => v.id === vid), 'gone from New Sale');
  assert.equal(ok(await get(`/api/sales/${sale}`)).id, sale, 'old sale still opens');
  assert.equal(ok(await get(`/api/suppliers/${sup}`)).owed, m(300), 'supplier still owed for the 1 bought');
  assert.equal((await del(`/api/products/${used}`)).status, 400, 'already deleted');
  // The empty category can now be deleted, and made again with the same name.
  ok(await del(`/api/categories/${cat}`));
  assert.ok(!ok(await get('/api/catalog')).categories.some((c) => c.id === cat));
  ok(await post('/api/categories', { name: 'Delete Product Test' }));
});

test('correct stock is gone: the old route no longer changes stock', async () => {
  const before = ok(await get('/api/sellable')).variants.find((v) => v.id === variantBulb).stock;
  assert.equal((await post(`/api/variants/${variantBulb}/stock`, { newStock: before + 5, reason: 'x', date: today })).status, 404);
  assert.equal(ok(await get('/api/sellable')).variants.find((v) => v.id === variantBulb).stock, before);
});

test('no duplicate customers: same phone or same ID card refused, same name allowed', async () => {
  const r1 = await post('/api/customers', { name: 'Other Person', phone: '+92 333 7654321' });
  assert.equal(r1.status, 400, 'same phone typed differently');
  assert.match(r1.data.error, /Ali Khan/);
  const r2 = await post('/api/customers', { name: 'Other Person', phone: '0345-1111111', idCard: '3520112345671' });
  assert.equal(r2.status, 400, 'same ID card without dashes');
  assert.equal((await post('/api/customers', { name: 'No Phone' })).status, 400, 'phone is required');
  const twin = ok(await post('/api/customers', { name: 'Ali Khan', phone: '0345-2222222' })).id;
  assert.equal((await put(`/api/customers/${twin}`, { phone: '0333-7654321' })).status, 400, 'edit cannot take another phone');
  ok(await put(`/api/customers/${twin}`, { name: 'Ali Khan 2', phone: '0345-2222222' }), 'edit keeping own phone works');
});

const solarStock = async () => ok(await get('/api/sellable')).variants.find((v) => v.id === variantSolar).stock;

test('finishing early with normal payments: 4% only for months used, extra is given back', async () => {
  ok(await post('/api/purchases', { supplierId, date: today, paidNow: 0, lines: [{ variantId: variantSolar, qty: 3, unitCost: m(28000) }] }));
  // 30,000 price, 10,000 advance, 6 months: 20,000 + 4% x 6 = 24,800 (in 2028, so the report is separate).
  const id = ok(await post('/api/sales', {
    customerId, date: '2028-01-05', saleType: 'installment', advance: m(10000), months: 6,
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }],
  })).id;
  // Customer pays 6,200 a month and finishes all 24,800 in 4 months.
  for (let i = 1; i <= 3; i++) {
    const r = ok(await post(`/api/sales/${id}/payments`, { amount: m(6200), date: `2028-0${i + 1}-05` }));
    assert.equal(r.refund, 0);
    assert.equal(r.earlyFinish, null);
  }
  const last = ok(await post(`/api/sales/${id}/payments`, { amount: m(6200), date: '2028-05-05' }));
  // 4 months: 20,000 + 4% x 4 = 23,200. Paid 24,800, so 1,600 is given back.
  assert.equal(last.earlyFinish.monthsUsed, 4);
  assert.equal(last.earlyFinish.entitledTotal, m(23200));
  assert.equal(last.refund, m(1600));

  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.totalToPay, m(23200));
  assert.equal(s.interest, m(3200));
  assert.equal(s.paidSoFar, m(23200));
  assert.equal(s.balance, 0);
  assert.equal(s.status, 'closed');
  assert.equal(s.receipts.at(-1).amount, -m(1600));

  // Profit: 6,800 at sale (10,000 + 24,800 - 28,000), minus the 1,600 given back.
  const r = ok(await get('/api/reports?from=2028-01-01&to=2028-12-31')).summary;
  assert.equal(r.profit, m(5200));
  assert.equal(r.cashIn, m(10000) + m(23200));
});

test('paying exactly by the plan for all 6 months gives nothing back', async () => {
  const id = ok(await post('/api/sales', {
    customerId, date: '2028-07-01', saleType: 'installment', advance: m(10000), months: 6,
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }],
  })).id;
  let s = ok(await get(`/api/sales/${id}`));
  while (s.status === 'open') {
    const r = ok(await post(`/api/sales/${id}/payments`, { amount: s.next.amount, date: '2028-08-01' }));
    assert.equal(r.refund, 0);
    s = ok(await get(`/api/sales/${id}`));
  }
  assert.equal(s.totalToPay, m(24800));
  assert.equal(s.paidSoFar, m(24800));
  // Return the item so the stock used by this test goes back (also checks a finished sale can be returned).
  ok(await post(`/api/sales/${id}/return`, { date: '2028-12-01' }));
});

test('give more time as a favour: same total, more months, no profit change; payoff stays fair', async () => {
  const id = ok(await post('/api/sales', {
    customerId, date: '2030-01-05', saleType: 'installment', advance: m(10000), months: 6,
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }],
  })).id;
  let s = ok(await get(`/api/sales/${id}`));
  ok(await post(`/api/sales/${id}/payments`, { amount: s.next.amount, date: '2030-02-05' }));

  assert.equal((await post(`/api/sales/${id}/extend`, { extraMonths: 2, withCharge: 'no', date: '2030-03-01' })).status, 400,
    'choice must be yes or no');
  const ext = ok(await post(`/api/sales/${id}/extend`, { extraMonths: 2, withCharge: false, date: '2030-03-01' }));
  assert.equal(ext.months, 8);
  assert.equal(ext.totalToPay, m(24800), 'total stays the same');
  assert.equal(ext.change, 0);

  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.months, 8);
  assert.equal(s.chargedMonths, 6);
  assert.equal(s.installments.length, 8);
  assert.equal(s.balance, m(24800) - s.paidSoFar);
  assert.equal(s.installments.filter((r) => r.status === 'open').length, 7);

  // Profit: only the sale profit (6,800). No extra from the favour.
  let rep = ok(await get('/api/reports?from=2030-01-01&to=2030-12-31')).summary;
  assert.equal(rep.profit, m(6800));

  // Close early in month 2 (1 month paid): 4% for 2 months.
  assert.equal(s.payoff.entitledTotal, m(21600));
  ok(await post(`/api/sales/${id}/payoff`, { date: '2030-03-05' }));
  rep = ok(await get('/api/reports?from=2030-01-01&to=2030-12-31')).summary;
  assert.equal(rep.profit, m(6800) - m(3200), 'profit drops by the 4% of the 4 unused months');
  ok(await post(`/api/sales/${id}/return`, { date: '2030-04-01' })); // put stock back for later tests
});

test('give more time with 4% (chosen on purpose) adds 4% for each extra month', async () => {
  const id = ok(await post('/api/sales', {
    customerId, date: '2031-01-05', saleType: 'installment', advance: m(10000), months: 6,
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }],
  })).id;
  const ext = ok(await post(`/api/sales/${id}/extend`, { extraMonths: 2, withCharge: true, date: '2031-02-01' }));
  assert.equal(ext.totalToPay, m(26400));
  assert.equal(ext.change, m(1600));
  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.chargedMonths, 8);
  ok(await post(`/api/sales/${id}/return`, { date: '2031-02-02' }));
});

test('return policy: all money the customer paid is given back, item goes back to stock', async () => {
  const stockStart = await solarStock();
  const owedBefore = ok(await get('/api/reports')).summary.receivables;
  const id = ok(await post('/api/sales', {
    customerId, date: '2029-01-05', saleType: 'installment', advance: m(10000), months: 6,
    lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }],
  })).id;
  assert.equal(await solarStock(), stockStart - 1);
  ok(await post(`/api/sales/${id}/payments`, { amount: 413333, date: '2029-02-05' }));
  let s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.moneyPaid, m(10000) + 413333);
  assert.equal(s.canReturn, true);

  const r = ok(await post(`/api/sales/${id}/return`, { date: '2029-02-10', note: 'not working' }));
  assert.equal(r.refunded, m(10000) + 413333, 'advance + installment paid back');
  assert.equal(r.itemsBack, 1);
  assert.equal(await solarStock(), stockStart);

  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.status, 'returned');
  assert.equal(s.returnedOn, '2029-02-10');
  assert.equal(s.balance, 0);
  assert.equal(s.canReturn, false);
  assert.ok(s.installments.every((row) => row.status === 'closed'));
  assert.equal(ok(await get('/api/reports')).summary.receivables, owedBefore, 'customer owes nothing more');
  assert.ok(!ok(await get('/api/due?date=2029-06-01')).items.some((i) => i.saleId === id), 'not in due list');

  // Nothing more can be done on a returned sale.
  assert.equal((await post(`/api/sales/${id}/return`, { date: '2029-02-11' })).status, 400);
  assert.equal((await post(`/api/sales/${id}/payments`, { amount: m(100), date: '2029-02-11' })).status, 400);
  assert.equal((await post(`/api/sales/${id}/payoff`, { date: '2029-02-11' })).status, 400);
  assert.equal((await post(`/api/sales/${id}/extend`, { extraMonths: 1, date: '2029-02-11' })).status, 400);

  // Cash sale returned: the full cash price is given back.
  const cashId = ok(await post('/api/sales', {
    date: '2029-03-01', saleType: 'cash', lines: [{ variantId: variantSolar, qty: 1, unitPrice: m(30000) }],
  })).id;
  const rc = ok(await post(`/api/sales/${cashId}/return`, { date: '2029-03-02' }));
  assert.equal(rc.refunded, m(30000));
  assert.equal(await solarStock(), stockStart);

  // Profit and cash for 2029: both sales were returned, so both are zero.
  const rep = ok(await get('/api/reports?from=2029-01-01&to=2029-12-31')).summary;
  assert.equal(rep.profit, 0);
  assert.equal(rep.cashIn, 0);
  assert.equal(rep.refunds, m(10000) + 413333 + m(30000));
});

// 1x1 pixel PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
let picProductId;

test('product picture: save, show, replace, list, remove; non-pictures refused', async () => {
  const cat = ok(await get('/api/catalog')).categories;
  const prod = cat.flatMap((c) => c.products).find((p) => p.variants.some((v) => v.id === variantSolar));
  picProductId = prod.id;
  assert.equal(prod.image_version, null, 'no picture at first');
  assert.equal((await get(`/api/products/${prod.id}/image`)).status, 404);

  // Not a picture: refused. Empty: refused. Unknown product: refused.
  assert.equal((await call('PUT', `/api/products/${prod.id}/image`, { data: Buffer.from('hello world').toString('base64') })).status, 400);
  assert.equal((await call('PUT', `/api/products/${prod.id}/image`, { data: '' })).status, 400);
  assert.equal((await call('PUT', '/api/products/99999/image', { data: PNG_B64 })).status, 400);

  // A PNG sent as a data string (how the screen sends it).
  ok(await call('PUT', `/api/products/${prod.id}/image`, { data: `data:image/png;base64,${PNG_B64}` }));
  let res = await fetch(`${base}/api/products/${prod.id}/image`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(PNG_B64, 'base64'));

  // It shows in the product list and in the items for sale.
  const p2 = ok(await get('/api/catalog')).categories.flatMap((c) => c.products).find((p) => p.id === prod.id);
  assert.ok(p2.image_version);
  const v = ok(await get('/api/sellable')).variants.find((x) => x.id === variantSolar);
  assert.equal(v.product_id, prod.id);
  assert.equal(v.image_version, p2.image_version);

  // Replace with a JPEG.
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]);
  ok(await call('PUT', `/api/products/${prod.id}/image`, { data: jpeg.toString('base64') }));
  res = await fetch(`${base}/api/products/${prod.id}/image`);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');

  // Too big: refused.
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(3_100_000)]);
  assert.equal((await call('PUT', `/api/products/${prod.id}/image`, { data: big.toString('base64') })).status, 400);

  // Remove, then put the PNG back for the backup test below.
  ok(await call('DELETE', `/api/products/${prod.id}/image`));
  assert.equal((await get(`/api/products/${prod.id}/image`)).status, 404);
  ok(await call('PUT', `/api/products/${prod.id}/image`, { data: PNG_B64 }));
});

test('manual backup creates a file, and it includes product pictures', async () => {
  const b = ok(await post('/api/backup', {}));
  assert.ok(fs.existsSync(b.file));
  assert.ok(fs.statSync(b.file).size > 0);
  const { DatabaseSync } = await import('node:sqlite');
  const copy = new DatabaseSync(b.file, { readOnly: true });
  const row = copy.prepare('SELECT mime, data FROM product_images WHERE product_id = ?').get(picProductId);
  copy.close();
  assert.equal(row.mime, 'image/png');
  assert.deepEqual(Buffer.from(row.data), Buffer.from(PNG_B64, 'base64'));
});

const put = (r, b) => call('PUT', r, b || {});
const del = (r) => call('DELETE', r);

test('supplier phone: required, numbers only, never shared; same name is fine', async () => {
  assert.equal((await post('/api/suppliers', { name: 'No Phone' })).status, 400, 'phone required');
  assert.equal((await post('/api/suppliers', { name: 'Bad Phone', phone: 'abc' })).status, 400, 'letters refused');
  assert.equal((await post('/api/suppliers', { name: 'Short', phone: '0300' })).status, 400, 'too short refused');
  const dup = await post('/api/suppliers', { name: 'Other Name', phone: '0300 1234567' });
  assert.equal(dup.status, 400, 'same phone with a space is still the same phone');
  assert.match(dup.data.error, /ABC Traders/);
  assert.equal((await post('/api/suppliers', { name: 'X', phone: '+92 300 1234567' })).status, 400, '+92 form is the same phone');
  const twin = ok(await post('/api/suppliers', { name: 'ABC Traders', phone: '0311-7654321' })).id;
  assert.ok(twin !== supplierId, 'two suppliers can share a name');
  const list = ok(await get('/api/suppliers')).suppliers;
  assert.ok(!('address' in list[0]), 'no address field any more');
});

test('supplier edit: change name and phone; cannot take another supplier\'s phone', async () => {
  const id = ok(await post('/api/suppliers', { name: 'Edit Me', phone: '0321-1111111' })).id;
  ok(await put(`/api/suppliers/${id}`, { name: 'Edited Name', phone: '0321-1111111' }), 'keeps its own phone');
  ok(await put(`/api/suppliers/${id}`, { name: 'Edited Name', phone: '0321-2222222' }));
  const s = ok(await get(`/api/suppliers/${id}`));
  assert.equal(s.name, 'Edited Name');
  assert.equal(s.phone, '0321-2222222');
  assert.equal((await put(`/api/suppliers/${id}`, { name: 'Edited Name', phone: '03001234567' })).status, 400);
  assert.equal((await put(`/api/suppliers/${id}`, { name: 'Edited Name', phone: '' })).status, 400);
  assert.equal((await put('/api/suppliers/99999', { name: 'Nobody', phone: '0399-9999999' })).status, 400);
});

test('supplier delete: blocked while the shop owes money, allowed after paying; history stays', async () => {
  const id = ok(await post('/api/suppliers', { name: 'Owed Supplier', phone: '0345-3333333' })).id;
  ok(await post('/api/purchases', { supplierId: id, date: today, paidNow: 0, lines: [{ variantId: variantBulb, qty: 1, unitCost: m(8000) }] }));
  const blocked = await del(`/api/suppliers/${id}`);
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /still has to pay Rs 8,000/);
  ok(await put(`/api/suppliers/${id}`, { name: 'Owed Supplier 2', phone: '0345-3333333' }), 'can still be edited');
  ok(await post(`/api/suppliers/${id}/pay`, { amount: m(8000), date: today }));
  ok(await del(`/api/suppliers/${id}`));
  assert.ok(!ok(await get('/api/suppliers')).suppliers.some((s) => s.id === id), 'gone from the list');
  // A new supplier may now reuse that phone, and the old purchase still counts in reports.
  ok(await post('/api/suppliers', { name: 'New Owner', phone: '0345-3333333' }));
  assert.equal((await del(`/api/suppliers/${id}`)).status, 400, 'cannot delete twice');
  // A supplier with no history is fully removed.
  const fresh = ok(await post('/api/suppliers', { name: 'Fresh', phone: '0355-4444444' })).id;
  ok(await del(`/api/suppliers/${fresh}`));
  assert.equal((await post('/api/purchases', { supplierId: fresh, date: today, paidNow: 0, lines: [{ variantId: variantBulb, qty: 1, unitCost: m(8000) }] })).status, 400,
    'cannot buy from a deleted supplier');
});

test('expense: edit every field, delete it; wrong ids and bad values refused', async () => {
  const id = ok(await post('/api/expenses', { date: today, title: 'Tea', amount: m(300) })).id;
  ok(await put(`/api/expenses/${id}`, { date: '2026-12-01', title: 'Tea and biscuits', amount: m(450), note: 'guests' }));
  let x = ok(await get('/api/expenses?from=2026-12-01&to=2026-12-01')).expenses.find((e) => e.id === id);
  assert.equal(x.title, 'Tea and biscuits');
  assert.equal(x.amount, m(450));
  assert.equal(x.note, 'guests');
  assert.equal((await put(`/api/expenses/${id}`, { date: '2026-12-01', title: 'Tea', amount: 0 })).status, 400);
  assert.equal((await put(`/api/expenses/${id}`, { date: '2026-13-45', title: 'Tea', amount: m(1) })).status, 400, 'bad date');
  assert.equal((await put(`/api/expenses/${id}`, { date: '', title: 'Tea', amount: m(1) })).status, 400, 'empty date');
  assert.match((await put('/api/expenses/99999', { date: today, title: 'X', amount: m(1) })).data.error, /Expense not found/);
  ok(await del(`/api/expenses/${id}`));
  x = ok(await get('/api/expenses?from=2026-12-01&to=2026-12-01')).expenses.find((e) => e.id === id);
  assert.equal(x, undefined);
  assert.match((await del(`/api/expenses/${id}`)).data.error, /Expense not found/);
});

test('category: rename checks duplicates; only an empty category can be deleted', async () => {
  const a = ok(await post('/api/categories', { name: 'Empty One' })).id;
  assert.equal((await put(`/api/categories/${a}`, { name: 'SOLAR' })).status, 400, 'duplicate name');
  ok(await put(`/api/categories/${a}`, { name: 'Empty Two' }));
  const solar = ok(await get('/api/catalog')).categories.find((c) => c.name === 'Solar').id;
  const r = await del(`/api/categories/${solar}`);
  assert.equal(r.status, 400);
  assert.match(r.data.error, /has 1 product/);
  ok(await del(`/api/categories/${a}`));
  assert.ok(!ok(await get('/api/catalog')).categories.some((c) => c.id === a));
});

test('product purchase history: each supplier, type, units and price; supplier page lists items', async () => {
  const prod = ok(await get('/api/catalog')).categories.find((c) => c.name === 'Solar').products[0].id;
  const s1 = ok(await post('/api/suppliers', { name: 'Supplier One', phone: '0333-5550001' })).id;
  const s2 = ok(await post('/api/suppliers', { name: 'Supplier Two', phone: '0333-5550002' })).id;
  ok(await post('/api/purchases', { supplierId: s1, date: today, paidNow: m(10000), lines: [{ variantId: variantAc, qty: 2, unitCost: m(210000) }] }));
  ok(await post('/api/purchases', { supplierId: s2, date: today, paidNow: 0, lines: [{ variantId: variantSolar, qty: 3, unitCost: m(27000) }] }));
  const list = ok(await get(`/api/products/${prod}/purchases`)).purchases;
  const one = list.find((x) => x.supplier_id === s1);
  assert.equal(one.variant_name, 'Solar AC DC');
  assert.equal(one.qty, 2);
  assert.equal(one.amount, m(420000));
  assert.ok(list.some((x) => x.supplier_name === 'Supplier Two' && x.qty === 3));
  assert.equal(ok(await get(`/api/suppliers/${s1}`)).owed, m(410000), 'owes total minus paid');
  assert.equal(ok(await get(`/api/suppliers/${s2}`)).owed, m(81000));
  assert.match(ok(await get(`/api/suppliers/${s1}`)).purchases[0].items, /Solar Light - Solar AC DC x2/);
});

async function newInstallmentItem(name) {
  const cat = ok(await post('/api/categories', { name: `${name} Cat` })).id;
  const prod = ok(await post('/api/products', { categoryId: cat, name })).id;
  const vid = ok(await post('/api/variants', { productId: prod, name: 'Standard', cashPrice: m(12000) })).id;
  ok(await post('/api/purchases', { supplierId, date: '2030-01-01', paidNow: 0, lines: [{ variantId: vid, qty: 5, unitCost: m(9000) }] }));
  return vid;
}
const sale12k = async (vid, date, months = 6) => ok(await post('/api/sales', {
  customerId, date, saleType: 'installment', advance: m(2000), months,
  lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }],
})).id;

test('example 12,000 with 2,000 advance, 6 months: month 1 paid, then pay everything in month 2', async () => {
  const vid = await newInstallmentItem('Example 12k');
  const id = await sale12k(vid, '2030-01-01');
  let s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.principal, m(10000));
  assert.equal(s.totalToPay, m(12400), '10,000 + 4% x 6 = 12,400');
  assert.deepEqual(s.installments.map((r) => r.due), [206666, 206666, 206666, 206666, 206666, 206670]);
  ok(await post(`/api/sales/${id}/payments`, { amount: 206666, date: '2030-02-01' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.payoff.monthsUsed, 2, 'month 1 paid + month 2 (the month he closes in)');
  assert.equal(s.payoff.entitledTotal, m(10800), '10,000 + 4% x 2');
  assert.equal(s.payoff.amountDue, 1080000 - 206666, 'pays 8,733.34 to close');
  const r = ok(await post(`/api/sales/${id}/payoff`, { date: '2030-02-15' }));
  assert.equal(r.amountDue, 873334);
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.balance, 0);
  assert.equal(s.totalToPay, m(10800));
  assert.equal(s.moneyPaid, m(12800), 'customer paid 12,800 in all: price 12,000 + 800');

  // Same customer, same month, but the rest is paid with "Save payment": same 12,800 in the end.
  const id2 = await sale12k(vid, '2030-01-01');
  ok(await post(`/api/sales/${id2}/payments`, { amount: 206666, date: '2030-02-01' }));
  const rest = ok(await get(`/api/sales/${id2}`)).balance;
  assert.equal(rest, 1240000 - 206666);
  const p2 = ok(await post(`/api/sales/${id2}/payments`, { amount: rest, date: '2030-02-15' }));
  assert.equal(p2.earlyFinish.monthsUsed, 2);
  assert.equal(p2.earlyFinish.entitledTotal, m(10800));
  assert.equal(p2.refund, m(1600), 'gives back 1,600');
  const s2 = ok(await get(`/api/sales/${id2}`));
  assert.equal(s2.moneyPaid, m(12800), 'same as Pay everything now');
  assert.equal(s2.totalToPay, m(10800));
});

test('fewer months: 6 -> 4 after month 1 is paid; 4% only for 4 months, rest spread over months 2-4', async () => {
  const vid = await newInstallmentItem('Shorten A');
  const id = await sale12k(vid, '2031-01-01');
  ok(await post(`/api/sales/${id}/payments`, { amount: 206666, date: '2031-02-01' }));
  const profitOf = async () => ok(await get('/api/reports?from=2031-01-01&to=2031-12-31')).summary.profit;
  const before = await profitOf();
  assert.equal(ok(await get(`/api/sales/${id}`)).lowestMonths, 2);
  assert.equal((await post(`/api/sales/${id}/shorten`, { fewerMonths: 5, date: '2031-02-02' })).status, 400, 'cannot go below 2 (month 1 paid + 1 open)');
  assert.equal((await post(`/api/sales/${id}/shorten`, { fewerMonths: 0, date: '2031-02-02' })).status, 400);
  const r = ok(await post(`/api/sales/${id}/shorten`, { fewerMonths: 2, date: '2031-02-02' }));
  assert.equal(r.months, 4);
  assert.equal(r.totalToPay, m(11600), '10,000 + 4% x 4');
  assert.equal(r.change, -m(800));
  assert.equal(r.balance, 1160000 - 206666);
  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.months, 4);
  assert.deepEqual(s.installments.map((x) => [x.no, x.due, x.paid, x.status]), [
    [1, 206666, 206666, 'closed'], [2, 317778, 0, 'open'], [3, 317778, 0, 'open'], [4, 317778, 0, 'open'],
  ]);
  assert.equal(s.installments[3].dueDate, '2031-05-01');
  assert.equal(await profitOf(), before - m(800), 'profit goes down by the 800 the customer saves');
  // Paying the 3 new months exactly finishes with nothing to give back.
  for (const d of ['2031-03-01', '2031-04-01', '2031-05-01']) {
    const p = ok(await post(`/api/sales/${id}/payments`, { amount: 317778, date: d }));
    assert.equal(p.refund, 0);
  }
  const done = ok(await get(`/api/sales/${id}`));
  assert.equal(done.balance, 0);
  assert.equal(done.moneyPaid, m(2000 + 11600));
  assert.equal((await post(`/api/sales/${id}/shorten`, { fewerMonths: 1, date: '2031-06-01' })).status, 400, 'nothing left to change');
});

test('fewer months after a favour: free months are removed first, then 4% comes off', async () => {
  const vid = await newInstallmentItem('Shorten B');
  const id = await sale12k(vid, '2032-01-01');
  ok(await post(`/api/sales/${id}/extend`, { extraMonths: 2, withCharge: false, date: '2032-01-02' }));
  let s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.months, 8);
  assert.equal(s.totalToPay, m(12400));
  let r = ok(await post(`/api/sales/${id}/shorten`, { fewerMonths: 2, date: '2032-01-03' }));
  assert.equal(r.months, 6);
  assert.equal(r.totalToPay, m(12400), 'removing the 2 free months costs nothing and saves nothing');
  r = ok(await post(`/api/sales/${id}/shorten`, { fewerMonths: 1, date: '2032-01-03' }));
  assert.equal(r.totalToPay, m(12000), '10,000 + 4% x 5');
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.installments.length, 5);
  assert.equal(s.installments.reduce((a, x) => a + x.due, 0), m(12000));
  assert.equal(s.lowestMonths, 1, 'nothing paid yet: can go down to 1 month');
  r = ok(await post(`/api/sales/${id}/shorten`, { fewerMonths: 4, date: '2032-01-03' }));
  assert.equal(r.totalToPay, m(10400));
  assert.equal(ok(await get(`/api/sales/${id}`)).installments.length, 1);
});

test('fewer months refused when already paid more than the shorter total, and on cash or returned sales', async () => {
  const vid = await newInstallmentItem('Shorten C');
  const id = await sale12k(vid, '2033-01-01');
  ok(await post(`/api/sales/${id}/payments`, { amount: m(11000), date: '2033-02-01' }));
  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.lowestMonths, 2);
  const bad = await post(`/api/sales/${id}/shorten`, { fewerMonths: 4, date: '2033-02-02' });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /Pay everything now/);
  assert.equal(ok(await get(`/api/sales/${id}`)).totalToPay, m(12400), 'nothing changed');
  const cash = ok(await post('/api/sales', { date: '2033-01-01', saleType: 'cash', lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }] })).id;
  assert.equal((await post(`/api/sales/${cash}/shorten`, { fewerMonths: 1, date: '2033-01-02' })).status, 400);
  const ret = await sale12k(vid, '2033-01-01');
  ok(await post(`/api/sales/${ret}/return`, { date: '2033-01-05' }));
  assert.equal((await post(`/api/sales/${ret}/shorten`, { fewerMonths: 1, date: '2033-01-06' })).status, 400);
});

test('expired license: viewing still works, changes are blocked, a new key unlocks', async () => {
  today = '2027-02-05';
  const blocked = await post('/api/categories', { name: 'Blocked' });
  assert.equal(blocked.status, 403);
  assert.match(blocked.data.error, /expired/);
  assert.equal((await get(`/api/sales/${saleA}`)).status, 200);
  assert.equal(ok(await get('/api/status')).license.state, 'expired');

  const lifetime = signPayload({ v: 1, machine: 'TEST-PC', shop: 'Test Shop', issued: '2027-02-05', expires: null }, privatePem);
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

test('month by month shows the money actually received in each month', async () => {
  const vid = await newInstallmentItem('Received item'); // price 12,000
  // 12,000 - 2,000 advance = 10,000 for 5 months at 4% = 12,000 total, 2,400 a month.
  const id = ok(await post('/api/sales', {
    customerId, date: '2031-05-01', saleType: 'installment', advance: m(2000), months: 5,
    lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }],
  })).id;
  // Month 1: pays 3,000 (600 more than due).
  ok(await post(`/api/sales/${id}/payments`, { amount: m(3000), date: '2031-05-02' }));
  let s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.installments[0].received, m(3000));
  assert.equal(s.installments[0].paid, m(2400));
  assert.equal(s.installments[1].received, 0);
  // Month 2: pays 1,000 (less than due).
  ok(await post(`/api/sales/${id}/payments`, { amount: m(1000), date: '2031-06-02' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.installments[0].received, m(3000));
  assert.equal(s.installments[1].received, m(1000));
  // Received in months always adds up to the money paid after the advance.
  assert.equal(s.installments.reduce((a, r) => a + r.received, 0), m(4000));
  // Giving more time keeps each month's received money where it was.
  ok(await post(`/api/sales/${id}/extend`, { extraMonths: 1, withCharge: false, date: '2031-06-03' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.installments[0].received, m(3000));
  assert.equal(s.installments[1].received, m(1000));
  // Pay everything now: the payoff money goes on the current month.
  ok(await post(`/api/sales/${id}/payoff`, { date: '2031-06-04' }));
  s = ok(await get(`/api/sales/${id}`));
  const got = s.installments.reduce((a, r) => a + r.received, 0);
  assert.equal(got, s.moneyPaid - m(2000));
});

test('sales list: filter by running, completed, cash, returned, and search', async () => {
  const all = ok(await get('/api/sales?status=all')).sales;
  assert.ok(all.length > 0);
  async function list(status, q = '') {
    return ok(await get(`/api/sales?status=${status}&q=${encodeURIComponent(q)}`)).sales;
  }
  const running = await list('running');
  const completed = await list('completed');
  const both = await list('both');
  const cash = await list('cash');
  const returned = await list('returned');
  assert.ok(running.every((s) => s.status === 'running' && s.sale_type === 'installment' && s.balance > 0 && !s.returned_on));
  assert.ok(completed.every((s) => s.status === 'completed' && s.balance === 0));
  assert.ok(cash.every((s) => s.status === 'cash' && s.sale_type === 'cash'));
  assert.ok(returned.every((s) => s.returned_on));
  assert.equal(both.length, running.length + completed.length);
  assert.equal(running.length + completed.length + cash.length + returned.length, all.length);
  assert.ok(running.length > 0, 'test data has running installments');
  for (const s of running) assert.equal(s.paid + s.balance, s.total_to_pay);
  // Search by sale number, customer name and item name.
  const one = running[0];
  assert.deepEqual((await list('all', `#${one.id}`)).map((s) => s.id), [one.id]);
  if (one.customer_name) assert.ok((await list('running', one.customer_name.slice(0, 3))).some((s) => s.id === one.id));
  const item = one.items.split(' - ')[0];
  assert.ok((await list('running', item.toUpperCase())).some((s) => s.id === one.id), 'search ignores capital letters');
  assert.equal((await list('all', 'zzz-no-such-thing')).length, 0);
});

test('sale page profit: full profit when paid, profit earned so far, changes with more time and return', async () => {
  const vid = await newInstallmentItem('Profit lines');
  const id = await sale12k(vid, '2034-01-01');
  let s = ok(await get(`/api/sales/${id}`));
  // Customer pays 2,000 + 12,400 = 14,400 for an item that cost 9,000: profit 5,400.
  assert.equal(s.profitTotal, m(5400));
  assert.equal(s.profitEarned, m(750), 'advance 2,000 of 14,400 brings 750 of the profit');
  ok(await post(`/api/sales/${id}/payments`, { amount: 206666, date: '2034-02-01' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.profitEarned, Math.round((540000 * 406666) / 1440000));
  // 2 more months with the 4% charge: total 13,200, profit 6,200.
  ok(await post(`/api/sales/${id}/extend`, { extraMonths: 2, date: '2034-02-02' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.profitTotal, m(6200));
  assert.equal(s.profitEarned, Math.round((620000 * 406666) / 1520000));
  // Return: all money back, no profit.
  ok(await post(`/api/sales/${id}/return`, { date: '2034-02-03' }));
  s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.profitTotal, 0);
  assert.equal(s.profitEarned, 0);
  // Cash sale: all profit is earned at once.
  const cash = ok(await post('/api/sales', { date: '2034-01-01', saleType: 'cash', lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }] })).id;
  s = ok(await get(`/api/sales/${cash}`));
  assert.equal(s.profitTotal, m(3000));
  assert.equal(s.profitEarned, m(3000));
});

test('big payment covers next months; more time later shares the balance over all unpaid months again', async () => {
  const vid = await newInstallmentItem('Prepaid months');
  const id = await sale12k(vid, '2035-01-01');
  ok(await post(`/api/sales/${id}/payments`, { amount: m(11000), date: '2035-02-01' }));
  let s = ok(await get(`/api/sales/${id}`));
  // 8,933.34 extra: months 2-5 (2,066.66 each) are covered, 666.70 comes off month 6.
  assert.deepEqual(s.installments.map((r) => r.due - r.paid), [0, 0, 0, 0, 0, 140000]);
  assert.equal(s.next.no, 6);
  assert.equal(s.balance, m(1400));
  assert.equal(s.lowestMonths, 2, 'covered months are not counted as used');
  ok(await post(`/api/sales/${id}/extend`, { extraMonths: 1, date: '2035-02-02' }));
  s = ok(await get(`/api/sales/${id}`));
  // 10,000 + 4% x 7 = 12,800; 11,000 paid; 1,800 shared over months 2-7.
  assert.equal(s.balance, m(1800));
  assert.deepEqual(s.installments.slice(1).map((r) => r.due - r.paid), [30000, 30000, 30000, 30000, 30000, 30000]);
});

test('profit changes belong to the sale day: return, more time, fewer months and early finish', async () => {
  const vid = await newInstallmentItem('Sale day profit');
  const profitOn = async (d) => ok(await get(`/api/reports?from=${d}&to=${d}`)).summary;
  // Sold on 1 Mar (profit 5,400), returned on 5 Mar.
  const a = await sale12k(vid, '2036-03-01');
  assert.equal((await profitOn('2036-03-01')).profit, m(5400));
  ok(await post(`/api/sales/${a}/return`, { date: '2036-03-05' }));
  let d1 = await profitOn('2036-03-01');
  assert.equal(d1.profit, 0, 'returned sale: no profit on its sale day');
  assert.equal(d1.salesCount, 0);
  assert.equal(d1.returnedCount, 1);
  const d5 = await profitOn('2036-03-05');
  assert.equal(d5.profit, 0, 'nothing is taken off on the return day');
  assert.equal(d5.refunds, m(2000), 'the money given back is still shown on the day it was paid');
  // Sold on 2 Mar, 2 more months with charge on 10 Mar, then 1 month fewer on 12 Mar.
  const b = await sale12k(vid, '2036-03-02');
  ok(await post(`/api/sales/${b}/extend`, { extraMonths: 2, date: '2036-03-10' }));
  assert.equal((await profitOn('2036-03-02')).profit, m(5400 + 800));
  assert.equal((await profitOn('2036-03-10')).profit, 0);
  ok(await post(`/api/sales/${b}/shorten`, { fewerMonths: 1, date: '2036-03-12' }));
  assert.equal((await profitOn('2036-03-02')).profit, m(5400 + 400));
  assert.equal((await profitOn('2036-03-12')).profit, 0);
  // Early finish on 20 Mar, nothing paid yet: only month 1 is charged (10,400).
  ok(await post(`/api/sales/${b}/payoff`, { date: '2036-03-20' }));
  assert.equal((await profitOn('2036-03-02')).profit, m(10400 + 2000 - 9000));
  assert.equal((await profitOn('2036-03-20')).profit, 0);
  // Reports sales list shows each sale's own profit.
  const list = ok(await get('/api/reports?from=2036-03-01&to=2036-03-02')).sales;
  assert.deepEqual(list.map((x) => x.profit), [0, m(3400)]);
});

test('payment, return, more time, fewer months and early finish cannot be dated before the sale', async () => {
  const vid = await newInstallmentItem('Date before sale');
  const id = await sale12k(vid, '2036-05-10');
  for (const [path, body] of [
    ['payments', { amount: m(100) }], ['return', {}], ['payoff', {}],
    ['extend', { extraMonths: 1 }], ['shorten', { fewerMonths: 1 }],
  ]) {
    const r = await post(`/api/sales/${id}/${path}`, { ...body, date: '2036-05-09' });
    assert.equal(r.status, 400, path);
    assert.match(r.data.error, /before the sale date/);
  }
});

test('missed months move to the next month; payment, late list and early finish agree', async () => {
  const vid = await newInstallmentItem('Missed months');
  // 12,000 item, 2,000 advance, 6 months at 4%: 12,400 to pay, 2,066.67 a month from 1 Feb.
  const id = await sale12k(vid, '2036-01-01');
  // 5 Mar: months 1 (1 Feb) and 2 (1 Mar) were not paid -> 2 months late, 4,133.32 to pay now.
  const due = ok(await get('/api/due?date=2036-03-05')).items.find((i) => i.saleId === id);
  assert.equal(due.status, 'overdue');
  assert.equal(due.lateMonths, 2);
  assert.equal(due.amountDue, 413332);
  assert.equal(due.dueDate, '2036-02-01');
  // Pays 6,200 on 5 Mar: months 1 and 2 are "not paid, moved"; month 3 got everything.
  ok(await post(`/api/sales/${id}/payments`, { amount: 620000, date: '2036-03-05' }));
  const s = ok(await get(`/api/sales/${id}`));
  assert.deepEqual(s.installments.slice(0, 3).map((r) => [r.moved, r.status, r.received]),
    [[206666, 'closed', 0], [413332, 'closed', 0], [0, 'closed', 620000]]);
  assert.equal(ok(await get('/api/due?date=2036-03-05')).items.find((i) => i.saleId === id).status, 'upcoming');
  // Pays everything on 6 Mar: months used = 2 missed + 1 paid + the current month = 4.
  ok(await post(`/api/sales/${id}/payoff`, { date: '2036-03-06' }));
  const after = ok(await get(`/api/sales/${id}`));
  assert.equal(after.totalToPay, m(10000 + 4 * 400));
  assert.equal(after.balance, 0);
});

test('send goods back to a supplier: only his goods, stock, average cost, bill and money back', async () => {
  const cat = ok(await post('/api/categories', { name: 'Return Sup Test' })).id;
  const prod = ok(await post('/api/products', { categoryId: cat, name: 'Ret Fan' })).id;
  const vid = ok(await post('/api/variants', { productId: prod, name: 'Standard', supplierCost: 0, cashPrice: m(3000) })).id;
  const other = ok(await post('/api/variants', { productId: prod, name: 'Other', supplierCost: 0, cashPrice: m(3000) })).id;
  const sA = ok(await post('/api/suppliers', { name: 'Ret A', phone: '0311-0000201' })).id;
  const sB = ok(await post('/api/suppliers', { name: 'Ret B', phone: '0311-0000202' })).id;
  // A: 4 at 1,000 (paid 1,000). B: 2 at 1,600. Stock 6, average 1,200.
  ok(await post('/api/purchases', { supplierId: sA, date: '2036-05-01', paidNow: m(1000), lines: [{ variantId: vid, qty: 4, unitCost: m(1000) }] }));
  ok(await post('/api/purchases', { supplierId: sB, date: '2036-05-01', paidNow: 0, lines: [{ variantId: vid, qty: 2, unitCost: m(1600) }] }));
  ok(await post('/api/purchases', { supplierId: sB, date: '2036-05-01', paidNow: 0, lines: [{ variantId: other, qty: 1, unitCost: m(500) }] }));
  const variant = async () => ok(await get('/api/sellable')).variants.find((x) => x.id === vid);
  assert.equal((await variant()).supplier_cost, m(1200));

  const a = ok(await get(`/api/suppliers/${sA}`));
  assert.deepEqual(a.returnable.map((r) => [r.variantId, r.canReturn, r.priceForOne]), [[vid, 4, m(1000)]], 'A sold only this item');
  // Goods bought from B cannot go back to A.
  assert.equal((await post(`/api/suppliers/${sA}/returns`, { variantId: other, qty: 1, date: '2036-05-02' })).status, 400);
  assert.equal((await post(`/api/suppliers/${sA}/returns`, { variantId: vid, qty: 5, date: '2036-05-02' })).status, 400, 'more than bought');
  assert.equal((await post(`/api/suppliers/${sA}/returns`, { variantId: vid, qty: 0, date: '2036-05-02' })).status, 400);

  // Send back 1 to A: 1,000 off the bill (owed 3,000 -> 2,000). Stock 5, average (7,200 - 1,000) / 5 = 1,240.
  const r1 = ok(await post(`/api/suppliers/${sA}/returns`, { variantId: vid, qty: 1, date: '2036-05-02', note: 'damaged' }));
  assert.equal(r1.amount, m(1000));
  assert.equal(r1.moneyBack, 0);
  assert.equal(r1.owed, m(2000));
  let v = await variant();
  assert.equal(v.stock, 5);
  assert.equal(v.supplier_cost, m(1240));
  assert.equal(ok(await get(`/api/suppliers/${sB}`)).owed, m(3700), 'B is not changed');

  // Pay A all 2,000, then send back 2 more: A owes nothing, so he gives 2,000 cash back.
  ok(await post(`/api/suppliers/${sA}/pay`, { amount: m(2000), date: '2036-05-03' }));
  const r2 = ok(await post(`/api/suppliers/${sA}/returns`, { variantId: vid, qty: 2, date: '2036-05-04' }));
  assert.equal(r2.moneyBack, m(2000));
  assert.equal(r2.owed, 0);
  const rep = ok(await get('/api/reports?from=2036-05-04&to=2036-05-04')).summary;
  assert.equal(rep.supplierReturns, m(2000));
  assert.equal(rep.supplierPaid, -m(2000), 'cash came back into the shop');

  // Only 1 left from A that can go back.
  a.returnable = ok(await get(`/api/suppliers/${sA}`)).returnable;
  assert.equal(a.returnable[0].canReturn, 1);
  v = await variant();
  assert.equal(v.stock, 3);
  assert.equal(v.stock * v.supplier_cost, m(1000 + 3200), '1 from A + 2 from B left in the shop');

  // Undo the first return: 1 piece comes back, A's bill goes up by 1,000.
  const d = ok(await get(`/api/suppliers/${sA}`)).returns.find((x) => x.qty === 1);
  ok(await call('DELETE', `/api/supplier-returns/${d.id}`));
  assert.equal((await variant()).stock, 4);
  assert.equal(ok(await get(`/api/suppliers/${sA}`)).owed, m(1000));
  // A supplier with returns on record is kept (hidden) when deleted after paying, not removed.
  ok(await post(`/api/suppliers/${sA}/pay`, { amount: m(1000), date: '2036-05-05' }));
  ok(await call('DELETE', `/api/suppliers/${sA}`));
});

test('sent back goods that were sold cannot go back', async () => {
  const vid = await newInstallmentItem('Sold then return'); // stock bought from the main supplier
  const sup = ok(await get('/api/sellable')).variants.find((x) => x.id === vid);
  const s = ok(await get('/api/suppliers')).suppliers;
  // Find the supplier this item was bought from.
  let who = null;
  for (const x of s) {
    const d = ok(await get(`/api/suppliers/${x.id}`));
    const r = d.returnable.find((y) => y.variantId === vid);
    if (r) { who = { id: x.id, r }; break; }
  }
  assert.ok(who, 'item has a supplier');
  assert.equal(who.r.canReturn, Math.min(who.r.left, sup.stock));
  const tooMany = await post(`/api/suppliers/${who.id}/returns`, { variantId: vid, qty: sup.stock + 1, date: '2036-05-02' });
  assert.equal(tooMany.status, 400);
});

test('customer return: admin gives back less; the money kept is profit of the sale day', async () => {
  const vid = await newInstallmentItem('Part refund'); // price 12,000, cost 9,000
  const id = await sale12k(vid, '2036-06-01'); // advance 2,000
  ok(await post(`/api/sales/${id}/payments`, { amount: m(3000), date: '2036-06-20' }));
  // Paid 5,000 in all. More than that cannot be given back.
  assert.equal((await post(`/api/sales/${id}/return`, { refund: m(5001), date: '2036-06-25' })).status, 400);
  assert.equal((await post(`/api/sales/${id}/return`, { refund: -100, date: '2036-06-25' })).status, 400);
  const r = ok(await post(`/api/sales/${id}/return`, { refund: m(4000), date: '2036-06-25' }));
  assert.equal(r.refunded, m(4000));
  assert.equal(r.kept, m(1000));
  const s = ok(await get(`/api/sales/${id}`));
  assert.equal(s.status, 'returned');
  assert.equal(s.moneyPaid, m(1000));
  assert.equal(s.profitTotal, m(1000));
  assert.equal(s.profitEarned, m(1000));
  // Profit belongs to the sale day; the cash given back is on the return day.
  assert.equal(ok(await get('/api/reports?from=2036-06-01&to=2036-06-01')).summary.profit, m(1000));
  assert.equal(ok(await get('/api/reports?from=2036-06-25&to=2036-06-25')).summary.refunds, m(4000));

  // Giving back nothing: all 2,000 advance is kept as profit.
  const id2 = await sale12k(vid, '2036-06-02');
  const r2 = ok(await post(`/api/sales/${id2}/return`, { refund: 0, date: '2036-06-26' }));
  assert.equal(r2.kept, m(2000));
  assert.equal(ok(await get(`/api/sales/${id2}`)).profitTotal, m(2000));
  // No amount typed: everything is given back, profit 0 (as before).
  const id3 = await sale12k(vid, '2036-06-03');
  const r3 = ok(await post(`/api/sales/${id3}/return`, { date: '2036-06-26' }));
  assert.equal(r3.refunded, m(2000));
  assert.equal(ok(await get(`/api/sales/${id3}`)).profitTotal, 0);
});

test('customers screen: owes, late, next payment, filters data; customer page totals and payments', async () => {
  const vid = await newInstallmentItem('Cust overview');
  const cid = ok(await post('/api/customers', { name: 'Overview Person', phone: '0345-9990001', guarantorName: 'Brother', guarantorPhone: '0345-9990002' })).id;
  const fresh = ok(await post('/api/customers', { name: 'No Sale Person', phone: '0345-9990003' })).id;
  // Old search used by New Sale is unchanged: no money fields.
  const plain = ok(await get('/api/customers?q=Overview')).customers[0];
  assert.deepEqual(Object.keys(plain).sort(), ['id', 'id_card', 'name', 'phone']);

  const r = ok(await post('/api/sales', {
    customerId: cid, date: '2036-01-10', saleType: 'installment',
    lines: [{ variantId: vid, qty: 1, unitPrice: m(12000) }], advance: m(2000), months: 5,
  }));
  const sale = ok(await get(`/api/sales/${r.id}`));
  const list = ok(await get('/api/customers?full=1&q=Person')).customers;
  const me = list.find((c) => c.id === cid);
  assert.equal(me.owes, sale.balance);
  assert.equal(me.sales, 1);
  assert.ok(['running', 'late'].includes(me.status));
  assert.equal(list.find((c) => c.id === fresh).status, 'no sales');
  assert.equal(list.find((c) => c.id === fresh).owes, 0);
  if (me.status === 'running') assert.equal(me.nextDate, sale.installments.find((x) => x.status === 'open').dueDate);

  const d = ok(await get(`/api/customers/${cid}`));
  assert.equal(d.summary.totalBought, sale.totalToPay + sale.advance);
  assert.equal(d.summary.totalBought - d.summary.totalPaid, d.summary.owes, 'bought - paid = owes');
  assert.equal(d.summary.totalPaid, m(2000));
  assert.equal(d.summary.owes, sale.balance);
  assert.equal(d.summary.lastPaidDate, '2036-01-10');
  assert.equal(d.payments.length, 1);
  assert.equal(d.payments[0].kind, 'advance');
  assert.equal(d.guarantor_name, 'Brother');
  // Old fields are still there.
  assert.equal(d.sales.length, 1);
  assert.equal(d.name, 'Overview Person');
});
