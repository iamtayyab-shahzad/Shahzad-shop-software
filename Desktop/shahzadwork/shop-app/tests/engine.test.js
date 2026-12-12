import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  addMonths, totalFor, splitEvenly, createPlan, applyPayment, payoffFigures,
  closeAllRows, extendPlan, currentInstallment,
} from '../shared/engine.js';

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

test('short payment of 1,000 adds 200 to each of the remaining 5 months', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  const short = 413333 - 100000; // paid 1,000 less than the month
  const { rows, refund } = applyPayment(plan, short);
  assert.equal(refund, 0);
  assert.equal(rows[0].status, 'closed');
  for (let i = 1; i < 6; i++) assert.equal(rows[i].due, plan.rows[i].due + 20000, `row ${i + 1}`);
  assert.equal(rows.reduce((a, r) => a + (r.due - r.paid), 0), 2480000 - short);
});

test('over payment of 1,000 takes 200 off each of the remaining 5 months', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  const { rows, refund } = applyPayment(plan, 413333 + 100000);
  assert.equal(refund, 0);
  assert.equal(rows[0].status, 'closed');
  for (let i = 1; i < 6; i++) assert.equal(rows[i].due, plan.rows[i].due - 20000, `row ${i + 1}`);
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

test('payoffFigures: paid in 4 of 6 months uses the simple total for 4 months', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  let state = plan;
  for (let i = 0; i < 4; i++) {
    const { rows } = applyPayment(state, state.rows.find((r) => r.status === 'open').due - 0);
    state = { ...state, rows };
  }
  const applied = 413333 * 4;
  const fig = payoffFigures(state, applied);
  assert.equal(fig.monthsUsed, 4);
  assert.equal(fig.entitledTotal, 2320000); // 20,000 + 4 x 800
  assert.equal(fig.amountDue, 2320000 - applied);
});

test('payoffFigures: refund when the customer already paid more than the entitled total', () => {
  const plan = createPlan({ cashPrice: 3000000, advance: 1000000, months: 6, startDate: '2026-12-12' });
  const closed = { ...plan, rows: plan.rows.map((r, i) => (i < 2 ? { ...r, paid: r.due, status: 'closed' } : r)) };
  const applied = 2400000; // more than entitled for 2 months (2,160,000)
  const fig = payoffFigures(closed, applied);
  assert.equal(fig.monthsUsed, 2);
  assert.equal(fig.amountDue, totalFor(P, 2) - applied);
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

test('random payments and extensions keep balance = total - money received', () => {
  for (let run = 0; run < 300; run++) {
    const plan = createPlan({ cashPrice: 3000000, advance: 0, months: 1 + (run % 12), startDate: '2026-01-15' });
    let state = plan;
    let applied = 0;
    for (let step = 0; step < 8; step++) {
      const open = state.rows.filter((r) => r.status === 'open');
      if (open.length === 0) break;
      if (step === 4 && run % 2 === 0) {
        const res = extendPlan({ plan: state, extraMonths: 1 + (run % 3), startDate: '2026-01-15', appliedMoney: applied });
        state = { ...state, rows: res.rows, totalToPay: res.totalToPay, months: res.months };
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
