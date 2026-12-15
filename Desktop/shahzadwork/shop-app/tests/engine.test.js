import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMonths, totalFor, splitEvenly, createPlan, applyPayment, payoffFigures,
  closeAllRows, extendPlan, currentInstallment, dueByDate, earlyFinishFigures,
  shortenPlan, rateToBp, planTotal, rollMissed, monthsPaidInto, lowestMonths,
}  from '../shared/engine.js';

const P = 2000000; // principal 20,000.00 in minor units

test('addMonths keeps the day and clamps to the month end', () => {
  assert.equal(addMonths('2026-12-12', 1), '2027-01-12');
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28');
  assert.equal(addMonths('2028-01-31', 1), '2028-02-29');
  assert.equal(addMonths('2026-11-15', 14), '2028-01-15');
});

test('totalFor adds 4% of the ORIGINAL principal per month (simple, not compound)', () => {
  assert.equal(totalFor(P, 0), P);
  assert.equal(totalFor(P, 1), 2080000); // 20,800.00
  assert.equal(totalFor(P, 4), 2320000); // 20,000 + 4 x 800 = 23,200.00
  assert.equal(totalFor(P, 6), 2480000); // 24,800.00 for 6 months
  assert.equal(totalFor(P, 8), 2640000); // 26,400.00 for 8 months
});

test('totalFor matches the owner examples: 2,000 for 6 months = 2,480, 8 months = 2,640', () => {
  assert.equal(totalFor(200000, 6), 248000);
  assert.equal(totalFor(200000, 8), 264000);
});

test('splitEvenly parts always add up to the total', () => {
  assert.deepEqual(splitEvenly(10, 3), [3, 3, 4]);
  assert.deepEqual(splitEvenly(2480000, 6), [413333, 413333, 413333, 413333, 413333, 413335]);
  for (let i = 0; i < 200; i++) {
    const total = Math.floor(Math.random() * 1e9);
    const parts = 1 + Math.floor(Math.random() * 60);
    assert.equal(splitEvenly(total, parts).reduce((a, b) => a + b, 0), total);
  }
});

test('createPlan: 30,000 item, 10,000 advance, 6 months', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  assert.equal(plan.principal, 2000000);
  assert.equal(plan.totalToPay, 2480000);   // 20,000 + 4,800
  assert.equal(plan.interest, 480000);
  assert.equal(plan.rows.length, 6);
  assert.equal(plan.rows[0].due, 413333);
  assert.equal(plan.rows[5].due, 413335);   // last month takes the 2 leftover
  assert.equal(plan.rows[0].dueDate, '2027-01-12');
  assert.equal(plan.rows[5].dueDate, '2027-06-12');
  assert.equal(plan.rows.reduce((a, r) => a + r.due, 0), 2480000);
});

test('createPlan: no advance is allowed and last month takes leftover', () => {
  const plan = createPlan({ cashPrice: 1000000, advance: 0, months: 3, startDate: '2026-12-12' });
  assert.equal(plan.principal, 1000000);
  assert.equal(plan.totalToPay, 1120000); // 10,000 + 1,200
  const dues = plan.rows.map((r) => r.due);
  assert.equal(dues[0], dues[1]);
  assert.equal(dues[2] - dues[0] >= 0 && dues[2] - dues[0] <= 2, true);
});

test('createPlan rejects bad input with clear messages', () => {
  assert.throws(() => createPlan({ cashPrice: 100, advance: 100, months: 2, startDate: '2026-01-01' }), /Advance must be less/);
  assert.throws(() => createPlan({ cashPrice: 100, advance: -1, months: 2, startDate: '2026-01-01' }), /negative/);
  assert.throws(() => createPlan({ cashPrice: 100, advance: 0, months: 0, startDate: '2026-01-01' }), /Months must be/);
  assert.throws(() => createPlan({ cashPrice: 100, advance: 0, months: 61, startDate: '2026-01-01' }), /Months must be/);
});

test('short payment of 1,000 adds the 1,000 to the next month only', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  const short = plan.rows[0].due - 100000; // paid 1,000 less than the month
  const { rows, refund } = applyPayment(plan, short);
  assert.equal(refund, 0);
  assert.equal(rows[0].status, 'closed');
  assert.equal(rows[1].due, plan.rows[1].due + 100000, 'month 2 gets the 1,000');
  for (let i = 2; i < 6; i++) assert.equal(rows[i].due, plan.rows[i].due, `row ${i + 1} not changed`);
  assert.equal(rows.reduce((a, r) => a + (r.due - r.paid), 0), 2480000 - short);
});

test('over payment of 1,000 takes the 1,000 off the next month only', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  const { rows, refund } = applyPayment(plan, plan.rows[0].due + 100000);
  assert.equal(refund, 0);
  assert.equal(rows[0].status, 'closed');
  assert.equal(rows[1].due, plan.rows[1].due - 100000, 'month 2 is 1,000 less');
  for (let i = 2; i < 6; i++) assert.equal(rows[i].due, plan.rows[i].due, `row ${i + 1} not changed`);
});

test('over payment bigger than the next month: next month becomes 0, the rest comes off the month after', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  // Month 1 is 4,133.33. Paying 10,000 leaves 5,866.67 extra: month 2 (4,133.33) is covered,
  // and 1,733.34 comes off month 3.
  const { rows, refund } = applyPayment(plan, 1000000);
  assert.equal(refund, 0);
  assert.equal(rows[1].due - rows[1].paid, 0, 'nothing left to pay in month 2');
  assert.equal(rows[2].due, 413333 - 173334);
  for (let i = 3; i < 6; i++) assert.equal(rows[i].due, plan.rows[i].due, `row ${i + 1} not changed`);
  assert.equal(rows.reduce((a, r) => a + (r.due - r.paid), 0), 2480000 - 1000000);
});

test('over payment on the last open month refunds the extra', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 2, startDate: '2026-12-12' });
  const first = applyPayment(plan, plan.rows[0].due);
  const { rows, refund } = applyPayment(first, plan.rows[1].due + 5000);
  assert.equal(refund, 5000);
  assert.ok(rows.every((r) => r.status === 'closed'));
});

test('a payment larger than everything left is fully refunded', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 2, startDate: '2026-12-12' });
  const closed = closeAllRows(plan);
  assert.equal(applyPayment({ ...plan, rows: closed }, 100).refund, 100);
});

test('payoffFigures: 4 months paid, pays everything in month 5 = simple total for 5 months', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  let state = plan;
  for (let i = 0; i < 4; i++) {
    const { rows } = applyPayment(state, state.rows.find((r) => r.status === 'open').due - 0);
    state = { ...state, rows };
  }
  const applied = 413333 * 4;
  const fig = payoffFigures(state, applied);
  assert.equal(fig.monthsUsed, 5);
  assert.equal(fig.entitledTotal, 2400000); // 20,000 + 5 x 800
  assert.equal(fig.amountDue, 2400000 - applied);
});

test('payoffFigures: refund when the customer already paid more than the entitled total', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  const closed = { ...plan, rows: plan.rows.map((r, i) => (i < 2 ? { ...r, paid: r.due, status: 'closed' } : r)) };
  const applied = 2400000; // more than entitled for 2 paid months + this month (2,240,000)
  const fig = payoffFigures(closed, applied);
  assert.equal(fig.monthsUsed, 3);
  assert.equal(fig.amountDue, totalFor(P, 3) - applied);
  assert.ok(fig.amountDue < 0);
});

test('closeAllRows closes every open month', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 3, startDate: '2026-12-12' });
  const rows = closeAllRows(plan);
  assert.ok(rows.every((r) => r.status === 'closed'));
});

test('extension 6 to 8 months recalculates from the original principal (simple)', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  const res = extendPlan({ plan: { ...plan, months: 6 }, extraMonths: 2, startDate: '2026-12-12', appliedMoney: 0 });
  assert.equal(res.months, 8);
  assert.equal(res.totalToPay, 2640000); // 26,400.00
  assert.equal(res.interest, 640000);
  assert.equal(res.change, 2640000 - 2480000);
  assert.equal(res.rows.length, 8);
  assert.equal(res.rows[7].dueDate, '2027-08-12');
  assert.equal(res.rows.reduce((a, r) => a + r.due, 0), 2640000);
});

test('extension subtracts payments already made before spreading the balance', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  let state = plan;
  for (let i = 0; i < 2; i++) state = { ...state, rows: applyPayment(state, 413333).rows };
  const applied = 413333 * 2;
  const res = extendPlan({ plan: state, extraMonths: 2, startDate: '2026-12-12', appliedMoney: applied });
  const balance = 2640000 - applied;
  const open = res.rows.filter((r) => r.status === 'open');
  assert.equal(open.length, 6);
  assert.equal(open.reduce((a, r) => a + (r.due - r.paid), 0), balance);
  assert.ok(res.rows.filter((r) => r.status === 'closed').every((r) => r.due === r.paid));
});

test('extension is refused when nothing is left and when the count is out of range', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 2, startDate: '2026-12-12' });
  assert.throws(() => extendPlan({ plan, extraMonths: 0, startDate: '2026-12-12', appliedMoney: 0 }), /between 1 and/);
  assert.throws(() => extendPlan({ plan, extraMonths: 25, startDate: '2026-12-12', appliedMoney: 0 }), /between 1 and/);
  assert.throws(() => extendPlan({ plan, extraMonths: 1, startDate: '2026-12-12', appliedMoney: plan.totalToPay }), /Nothing is left/);
});

test('currentInstallment returns the next open month', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 3, startDate: '2026-12-12' });
  assert.deepEqual(currentInstallment(plan.rows), { no: 1, dueDate: '2027-01-12', amount: plan.rows[0].due });
  assert.equal(currentInstallment(closeAllRows(plan)), null);
});

test('dueByDate adds up every unpaid month that is due by the given day', () => {
  // 30,000 cash price, no advance, 3 months: 33,600 total, 11,200 a month.
  const plan = createPlan({ cashPrice: 3000000, advance: 0, months: 3, startDate: '2026-10-01' });
  const short = (x) => ({ months: x.months, amount: x.amount });
  assert.deepEqual(short(dueByDate(plan.rows, '2026-10-31')), { months: 0, amount: 0 });
  assert.deepEqual(short(dueByDate(plan.rows, '2026-11-01')), { months: 1, amount: 1120000 });
  assert.deepEqual(short(dueByDate(plan.rows, '2026-12-13')), { months: 2, amount: 2240000 });
  // A short payment of 1,200 closes month 1; the 10,000 shortfall is added to
  // month 2 only (21,200). On 13 Dec only month 2 is late.
  const { rows } = applyPayment(plan, 120000);
  assert.deepEqual(short(dueByDate(rows, '2026-12-13')), { months: 1, amount: 2120000 });
});

test('a month not paid by its date moves to the next month, and on and on', () => {
  // 30,000, no advance, 3 months from 1 Oct: 11,200 due on 1 Nov, 1 Dec and 1 Jan.
  const plan = createPlan({ cashPrice: 3000000, advance: 0, months: 3, startDate: '2026-10-01' });
  // Paying on the due date itself is on time: nothing moves.
  assert.deepEqual(rollMissed(plan.rows, '2026-11-01').map((r) => r.due), [1120000, 1120000, 1120000]);
  // 2 Nov, nothing paid: month 1 is closed as not paid, month 2 becomes 22,400.
  let rows = rollMissed(plan.rows, '2026-11-02');
  assert.deepEqual(rows.map((r) => [r.due, r.status, r.moved || 0, r.carried || 0]),
    [[0, 'closed', 1120000, 0], [2240000, 'open', 0, 1120000], [1120000, 'open', 0, 0]]);
  // Still late: 1 month, 11,200 to pay now, since 1 Nov.
  assert.deepEqual(dueByDate(rows, '2026-11-02'), { months: 1, amount: 1120000, missed: 1, since: '2026-11-01' });
  // 2 Dec, still nothing: everything moves to month 3 (33,600). The last month stays open.
  rows = rollMissed(plan.rows, '2026-12-02');
  assert.deepEqual(rows.map((r) => r.due), [0, 0, 3360000]);
  assert.equal(rows[1].moved, 2240000);
  assert.deepEqual(dueByDate(rows, '2026-12-02'), { months: 2, amount: 2240000, missed: 2, since: '2026-11-01' });
  // 2 Jan: the last month has no next month, so it stays open and late (3 months).
  rows = rollMissed(rows, '2027-01-02');
  assert.deepEqual(rows.map((r) => r.due), [0, 0, 3360000]);
  assert.equal(dueByDate(rows, '2027-01-02').months, 3);
  assert.equal(dueByDate(rows, '2027-01-02').amount, 3360000);
  // Missed months count as used for an early finish, and cannot be removed by fewer months.
  rows = rollMissed(plan.rows, '2026-11-02');
  assert.equal(monthsPaidInto(rows), 1);
  assert.equal(lowestMonths({ ...plan, rows }), 2);
});

test('paying part of the missed money: the rest still shows as late', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 0, months: 3, startDate: '2026-10-01' });
  const rows = rollMissed(plan.rows, '2026-11-10'); // month 2 = 22,400 (11,200 missed)
  // Pays 5,000: month 2 is closed short; 17,400 goes to month 3, and 6,200 of it is still missed money.
  const after = applyPayment({ ...plan, rows }, 500000).rows;
  assert.deepEqual(after.map((r) => r.due), [0, 500000, 1120000 + 1740000]);
  assert.equal(after[2].carried, 620000);
  assert.equal(dueByDate(after, '2026-11-10').amount, 620000);
  // Pays the full missed money: no longer late.
  const ok2 = applyPayment({ ...plan, rows }, 1120000).rows;
  assert.equal(dueByDate(ok2, '2026-11-10').months, 0);
});

test('earlyFinishFigures: all paid in 4 of 6 months gives back the 4% of the 2 unused months', () => {
  let plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-13' });
  let applied = 0;
  let early = null;
  for (let i = 0; i < 4; i++) {
    const { rows, refund } = applyPayment(plan, 620000);
    applied += 620000 - refund;
    early = earlyFinishFigures(plan, rows, applied);
    plan = { ...plan, rows };
    if (i < 3) assert.equal(early, null, `not finished after payment ${i + 1}`);
  }
  assert.deepEqual(early, { monthsUsed: 4, entitledTotal: 2320000, refund: 160000 });
});

test('earlyFinishFigures: paying the normal 6 months gives nothing back', () => {
  let plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-13' });
  let applied = 0;
  for (const r of [...plan.rows]) {
    const res = applyPayment(plan, r.due);
    applied += r.due;
    assert.equal(earlyFinishFigures(plan, res.rows, applied), null);
    plan = { ...plan, rows: res.rows };
  }
});

test('give more time as a favour: same total, spread over more months, no extra charge', () => {
  // 30,000 price, 10,000 advance, 6 months: 24,800. Customer paid 2 months (8,266.66).
  let plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-13' });
  let applied = 0;
  for (let i = 0; i < 2; i++) {
    const due = plan.rows[i].due;
    plan = { ...plan, rows: applyPayment(plan, due).rows };
    applied += due;
  }
  const res = extendPlan({ plan, extraMonths: 2, startDate: '2026-12-13', appliedMoney: applied, withCharge: false });
  assert.equal(res.months, 8);
  assert.equal(res.chargedMonths, 6);
  assert.equal(res.totalToPay, 2480000, 'total unchanged');
  assert.equal(res.change, 0);
  const open = res.rows.filter((r) => r.status === 'open');
  assert.equal(open.length, 6);
  assert.equal(open.reduce((a, r) => a + r.due - r.paid, 0), 2480000 - applied);
  assert.equal(res.rows.at(-1).dueDate, '2027-08-13');
});

test('give more time with 4%: each extra month adds 4% of the remaining amount', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-13' });
  const res = extendPlan({ plan, extraMonths: 2, startDate: '2026-12-13', appliedMoney: 0, withCharge: true });
  assert.equal(res.chargedMonths, 8);
  assert.equal(res.totalToPay, 2640000);
  assert.equal(res.change, 160000);
});

test('favour, then 4%: only the months with charge are counted', () => {
  let plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-13' });
  let res = extendPlan({ plan, extraMonths: 2, startDate: '2026-12-13', appliedMoney: 0, withCharge: false });
  plan = { ...plan, rows: res.rows, totalToPay: res.totalToPay, months: res.months, chargedMonths: res.chargedMonths };
  res = extendPlan({ plan, extraMonths: 1, startDate: '2026-12-13', appliedMoney: 0, withCharge: true });
  assert.equal(res.months, 9);
  assert.equal(res.chargedMonths, 7);
  assert.equal(res.totalToPay, 2000000 + 560000); // 20,000 + 4% x 7
});

test('early payoff after a favour never charges 4% for the free months', () => {
  // 6 months charged, 2 free months added. Customer pays 7 months then closes.
  let plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-13' });
  const res = extendPlan({ plan, extraMonths: 2, startDate: '2026-12-13', appliedMoney: 0, withCharge: false });
  plan = { ...plan, rows: res.rows, totalToPay: res.totalToPay, months: res.months, chargedMonths: res.chargedMonths };
  let applied = 0;
  for (let i = 0; i < 7; i++) {
    const due = plan.rows[i].due;
    plan = { ...plan, rows: applyPayment(plan, due).rows };
    applied += due;
  }
  const fig = payoffFigures(plan, applied);
  assert.equal(fig.monthsUsed, 8);
  assert.equal(fig.entitledTotal, 2480000, '4% for 6 months only, not 8');
  // Paid 4 of 8 months after the favour, closes in month 5: 4% for 5 months.
  let plan2 = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-13' });
  const r2 = extendPlan({ plan: plan2, extraMonths: 2, startDate: '2026-12-13', appliedMoney: 0, withCharge: false });
  plan2 = { ...plan2, rows: r2.rows, totalToPay: r2.totalToPay, months: r2.months, chargedMonths: r2.chargedMonths };
  let applied2 = 0;
  for (let i = 0; i < 4; i++) {
    const due = plan2.rows[i].due;
    plan2 = { ...plan2, rows: applyPayment(plan2, due).rows };
    applied2 += due;
  }
  assert.equal(payoffFigures(plan2, applied2).entitledTotal, 2400000);
});

test('"Pay everything now" and paying the rest with "Save payment" always give the same total', () => {
  for (let run = 0; run < 400; run++) {
    const months = 1 + (run % 12);
    const plan = createPlan({ cashPrice: 1200000 + run * 137, advance: (run % 3) * 100000, months, startDate: '2026-01-15' });
    let state = plan;
    let applied = 0;
    const paidMonths = run % months; // 0 .. months-1 months paid before closing
    for (let i = 0; i < paidMonths; i++) {
      const open = state.rows.find((r) => r.status === 'open');
      // Sometimes pay a bit more or less than the month.
      const amount = Math.max(1, open.due - open.paid + ((run * 7 + i) % 5 - 2) * 1000);
      if (amount >= state.totalToPay - applied) break;
      state = { ...state, rows: applyPayment(state, amount).rows };
      applied += amount;
    }
    // Way 1: Pay everything now.
    const fig = payoffFigures(state, applied);
    const way1 = applied + fig.amountDue;
    // Way 2: Save payment of the whole rest; any extra is given back.
    const rest = state.totalToPay - applied;
    const { rows } = applyPayment(state, rest);
    const early = earlyFinishFigures(state, rows, applied + rest);
    const way2 = applied + rest - (early ? early.refund : 0);
    assert.equal(way1, way2, `run ${run}: months ${months}, paid ${paidMonths}`);
  }
});

test('random payments and extensions keep balance = total - money received', () => {
  for (let run = 0; run < 300; run++) {
    const plan = createPlan({ cashPrice: 3000000, advance: 0, months: 1 + (run % 12), startDate: '2026-01-15' });
    let state = plan;
    let applied = 0;
    for (let step = 0; step < 8; step++) {
      const open = state.rows.filter((r) => r.status === 'open');
      if (open.length === 0) break;
      if (step === 4 && run % 2 === 0) {
        const res = extendPlan({
          plan: state, extraMonths: 1 + (run % 3), startDate: '2026-01-15', appliedMoney: applied,
          withCharge: run % 4 === 0, // half with 4%, half as a favour
        });
        state = { ...state, rows: res.rows, totalToPay: res.totalToPay, months: res.months, chargedMonths: res.chargedMonths };
        const left = state.rows.reduce((a, r) => a + (r.due - r.paid), 0);
        assert.equal(left, state.totalToPay - applied, `after extension, run ${run}`);
        continue;
      }
      const amount = 1 + Math.floor(Math.random() * 600000);
      const { rows, refund } = applyPayment(state, amount);
      applied += amount - refund;
      state = { ...state, rows };
      const left = state.rows.reduce((a, r) => a + (r.due - r.paid), 0);
      assert.equal(left, state.totalToPay - applied, `run ${run} step ${step}`);
    }
  }
});

// ---------- Commission chosen per sale, and a total typed by hand ----------
const U = (whole) => whole * 100; // rupees to minor units
const sum = (rows) => rows.reduce((a, r) => a + r.due, 0);

test('commission % per sale: 2,000 at 3% for 6 months = 2,360; at 0% = 2,000', () => {
  assert.equal(totalFor(U(2000), 6, 300), U(2360));
  assert.equal(totalFor(U(2000), 6, 0), U(2000));
  assert.equal(totalFor(U(2000), 6), U(2480)); // default still 4%
  const p = createPlan({ cashPrice: U(30000), advance: U(10000), months: 6, startDate: '2026-01-01', ratePercent: 5 });
  assert.equal(p.totalToPay, U(26000));
  assert.equal(p.rateBp, 500);
  assert.equal(p.adjustment, 0);
  assert.equal(sum(p.rows), U(26000));
  const half = createPlan({ cashPrice: U(10000), months: 2, startDate: '2026-01-01', ratePercent: 3.5 });
  assert.equal(half.totalToPay, U(10700));
});

test('commission must be 0 to 50 with at most 2 digits after the point', () => {
  assert.equal(rateToBp(4), 400);
  assert.equal(rateToBp(4.25), 425);
  assert.equal(rateToBp('3.5'), 350);
  assert.throws(() => rateToBp(-1));
  assert.throws(() => rateToBp(51));
  assert.throws(() => rateToBp(3.555));
  assert.throws(() => rateToBp('abc'));
});

test('typed total sets the %: 12,400 changed to 12,500 makes it 4.17% per month', () => {
  const p = createPlan({ cashPrice: U(10000), months: 6, startDate: '2026-01-01', totalToPay: U(12500) });
  assert.equal(p.totalToPay, U(12500));
  assert.equal(p.rateBp, 417); // 2,500 / 10,000 / 6 months = 4.1667% -> 4.17%
  assert.equal(p.adjustment, -U(2)); // 4.17% gives 12,502, so 2 rounding
  assert.equal(p.interest, U(2500));
  assert.equal(sum(p.rows), U(12500));
  // Lower total -> lower %.
  const d = createPlan({ cashPrice: U(10000), months: 6, startDate: '2026-01-01', totalToPay: U(12000) });
  assert.equal(d.rateBp, 333);
  assert.equal(sum(d.rows), U(12000));
  // A round total that fits exactly gives no rounding.
  const e = createPlan({ cashPrice: U(10000), months: 5, startDate: '2026-01-01', totalToPay: U(12500) });
  assert.equal(e.rateBp, 500);
  assert.equal(e.adjustment, 0);
  // Never less than the remaining amount.
  assert.throws(() => createPlan({ cashPrice: U(10000), months: 6, startDate: '2026-01-01', totalToPay: U(9999) }), /less than the remaining/);
  // Equal to the remaining amount is 0%.
  const z = createPlan({ cashPrice: U(10000), months: 6, startDate: '2026-01-01', totalToPay: U(10000) });
  assert.equal(z.rateBp, 0);
  assert.equal(z.interest, 0);
  // More than 50% a month is refused.
  assert.throws(() => createPlan({ cashPrice: U(10000), months: 1, startDate: '2026-01-01', totalToPay: U(16000) }), /more than 50%/);
});

test('the % from a typed total is used for early payoff, more time and fewer months', () => {
  // 10,000 for 6 months typed as 13,100: 3,100 / 60,000 = 5.1667% -> 5.17%, 13,102 - 2 rounding.
  const p = createPlan({ cashPrice: U(10000), months: 6, startDate: '2026-01-01', ratePercent: 4, totalToPay: U(13100) });
  assert.equal(p.rateBp, 517);
  assert.equal(p.adjustment, -U(2));
  // Month 1 paid, then pay everything in month 2: 10,000 + 5.17% x 2 - 2 = 11,032.
  const after1 = { ...p, rows: applyPayment(p, p.rows[0].due).rows };
  const fig = payoffFigures(after1, p.rows[0].due);
  assert.equal(fig.monthsUsed, 2);
  assert.equal(fig.entitledTotal, U(11032));
  // More time with charge: 8 months at 5.17% - 2 = 14,134.
  const ext = extendPlan({ plan: p, extraMonths: 2, startDate: '2026-01-01', appliedMoney: 0, withCharge: true });
  assert.equal(ext.totalToPay, U(14134));
  // Favour: total stays.
  const fav = extendPlan({ plan: p, extraMonths: 2, startDate: '2026-01-01', appliedMoney: 0, withCharge: false });
  assert.equal(fav.totalToPay, U(13100));
  // Fewer months: 4 months at 5.17% - 2 = 12,066.
  const cut = shortenPlan({ plan: p, fewerMonths: 2, appliedMoney: 0 });
  assert.equal(cut.totalToPay, U(12066));
});

test('a typed lower total gives a lower % and early payoff never goes below the remaining amount', () => {
  // 10,100 on 10,000 for 6 months = 0.17%: pay all in month 1 = 10,000 + 17 - 2 = 10,015.
  const p = createPlan({ cashPrice: U(10000), months: 6, startDate: '2026-01-01', totalToPay: U(10100) });
  assert.equal(p.rateBp, 17);
  assert.equal(payoffFigures(p, 0).entitledTotal, U(10015));
  assert.equal(planTotal(p, 6), U(10100));
  // Rounding can never take a payoff below the remaining amount.
  assert.equal(planTotal({ ...p, rateBp: 0, adjustment: -U(5) }, 1), U(10000));
});

test('with any % and typed total, "Pay everything now" and paying the rest always agree', () => {
  for (let run = 0; run < 500; run++) {
    const months = 1 + (run % 12);
    const ratePercent = [0, 2, 3.5, 4, 5, 7.25][run % 6];
    const cashPrice = 1200000 + run * 137;
    const advance = (run % 3) * 100000;
    const worked = totalFor(cashPrice - advance, months, rateToBp(ratePercent));
    const typed = run % 4 === 0 ? undefined : Math.max(cashPrice - advance, worked + ((run * 31) % 9 - 4) * 5000);
    const plan = createPlan({ cashPrice, advance, months, startDate: '2026-01-15', ratePercent, totalToPay: typed });
    assert.equal(sum(plan.rows), plan.totalToPay);
    let state = plan;
    let applied = 0;
    const paidMonths = run % months;
    for (let i = 0; i < paidMonths; i++) {
      const open = state.rows.find((r) => r.status === 'open');
      const amount = Math.max(1, open.due - open.paid + ((run * 7 + i) % 5 - 2) * 1000);
      if (amount >= state.totalToPay - applied) break;
      state = { ...state, rows: applyPayment(state, amount).rows };
      applied += amount;
    }
    const fig = payoffFigures(state, applied);
    assert.ok(fig.entitledTotal >= plan.principal && fig.entitledTotal <= plan.totalToPay, `run ${run}: payoff total in range`);
    const way1 = applied + fig.amountDue;
    const rest = state.totalToPay - applied;
    const { rows } = applyPayment(state, rest);
    const early = earlyFinishFigures(state, rows, applied + rest);
    const way2 = applied + rest - (early ? early.refund : 0);
    assert.equal(way1, way2, `run ${run}: rate ${ratePercent}, months ${months}, paid ${paidMonths}`);
  }
});
