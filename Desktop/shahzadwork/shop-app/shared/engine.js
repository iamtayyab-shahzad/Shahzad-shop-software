// Installment rules engine (simple monthly commission, full recalculation on extension).
// Pure functions only: no database, no browser code. The same file runs on
// the server (when saving) and in the browser (for the live preview), so the
// preview can never disagree with what gets saved.
//
// Rules:
// 1. Principal = cash price minus advance. Advance is optional.
// 2. Total for N months = principal + R% of the ORIGINAL principal for each month.
//    R (the commission %) is chosen at the time of each sale; 4% is the usual value.
//    Simple interest, never compounded:
//        total = principal + (principal x R x N / 100)   (rounded to the whole minor unit)
//    Interest = total - principal.
//    The admin may also change the total by hand (for example 1,240 -> 1,250). The
//    difference is the sale's "adjustment" and stays the same in every later
//    recalculation (extension, fewer months, early payoff). A total is never less
//    than the principal.
// 3. Monthly dues split the total evenly. The last month takes any leftover.
// 4. Short payment: the missing money is added to the next open month only.
// 5. Over payment: the extra is taken off the next open month (then the one after, if it
//    is more than a whole month). Any extra
//    that cannot be taken off is refunded.
// 6. Early payoff: the total is recalculated for the months actually paid
//    (principal + 4% of principal x monthsPaid). The difference is collected or refunded in cash.
// 7. Extension: the total is recalculated from the ORIGINAL principal for the NEW
//    total number of months. Payments already made are subtracted, and the
//    remaining balance is spread over the open months.
//
// All amounts are integer minor units (see money.js).

export const RATE_PERCENT = 4; // usual commission, the default on New Sale
export const MAX_RATE_PERCENT = 50;

// Commission is kept in hundredths of a percent (4% = 400, 3.5% = 350) so it is a whole number.
export function rateToBp(ratePercent) {
  const n = Number(ratePercent);
  if (!Number.isFinite(n) || n < 0 || n > MAX_RATE_PERCENT) {
    throw new Error(`Commission must be between 0 and ${MAX_RATE_PERCENT}%`);
  }
  const bp = Math.round(n * 100);
  if (Math.abs(bp - n * 100) > 1e-6) throw new Error('Commission can have at most 2 digits after the point');
  return bp;
}
export const MAX_MONTHS = 60;
export const MAX_EXTEND = 24;

// Adds whole months to a "YYYY-MM-DD" date. If the day does not exist in the
// target month (for example 31 Jan + 1 month), the last day of that month is used.
export function addMonths(isoDate, months) {
  const [year, month, day] = isoDate.split('-').map(Number);
  const first = new Date(Date.UTC(year, month - 1 + months, 1));
  const lastDay = new Date(
    Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0),
  ).getUTCDate();
  first.setUTCDate(Math.min(day, lastDay));
  return first.toISOString().slice(0, 10);
}

// Total to pay: principal plus R% of the ORIGINAL principal for each month.
// Simple interest, not compounded: total = principal + principal x R% x months.
// rateBp: commission in hundredths of a percent (400 = 4%).
export function totalFor(principal, months, rateBp = RATE_PERCENT * 100) {
  return principal + Math.round((principal * rateBp * months) / 10000);
}

function rateOf(plan) {
  return plan.rateBp ?? RATE_PERCENT * 100;
}

// The plan's total for a number of charged months: the commission for those months,
// plus the admin's change to the total. Never less than the principal.
export function planTotal(plan, months) {
  return Math.max(plan.principal, totalFor(plan.principal, months, rateOf(plan)) + (plan.adjustment || 0));
}

// Split a total into equal parts. Any leftover goes to the last part,
// so the parts always add up exactly to the total.
export function splitEvenly(total, parts) {
  const base = Math.floor(total / parts);
  const out = new Array(parts).fill(base);
  out[parts - 1] += total - base * parts;
  return out;
}

function assertWhole(value, name) {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a whole number`);
  }
}

// Creates the installment plan for a sale.
// cashPrice, advance: minor units. months: 1..MAX_MONTHS.
// ratePercent: commission per month (default 4). totalToPay: optional total typed by the
// admin instead of the worked-out one; it must be at least the remaining amount.
export function createPlan({ cashPrice, advance = 0, months, startDate, ratePercent = RATE_PERCENT, totalToPay: typedTotal }) {
  assertWhole(cashPrice, 'Cash price');
  assertWhole(advance, 'Advance');
  if (cashPrice <= 0) throw new Error('Cash price must be more than zero');
  if (advance < 0) throw new Error('Advance cannot be negative');
  if (advance >= cashPrice) {
    throw new Error('Advance must be less than the price. Use a cash sale for full payment');
  }
  if (!Number.isInteger(months) || months < 1 || months > MAX_MONTHS) {
    throw new Error(`Months must be between 1 and ${MAX_MONTHS}`);
  }
  let rateBp = rateToBp(ratePercent);
  const principal = cashPrice - advance;
  const worked = totalFor(principal, months, rateBp);
  let totalToPay = worked;
  if (typedTotal !== undefined && typedTotal !== null) {
    assertWhole(typedTotal, 'Total to pay');
    if (typedTotal < principal) {
      throw new Error('Total to pay cannot be less than the remaining amount (price minus advance)');
    }
    totalToPay = typedTotal;
    // A total typed by hand sets the commission %: the % per month that gives this total
    // (kept to 2 digits after the point, like 4.17%). Later changes use this %.
    rateBp = Math.round(((typedTotal - principal) * 10000) / (principal * months));
    if (rateBp > MAX_RATE_PERCENT * 100) {
      throw new Error(`This total is more than ${MAX_RATE_PERCENT}% commission per month. Type a smaller total`);
    }
  }
  // Only a few paisa/rupees of rounding when a total was typed, 0 otherwise.
  const adjustment = totalToPay - totalFor(principal, months, rateBp);
  const interest = totalToPay - principal;
  const dues = splitEvenly(totalToPay, months);
  const rows = dues.map((due, i) => ({
    no: i + 1,
    dueDate: addMonths(startDate, i + 1),
    due,
    paid: 0,
    status: 'open',
  }));
  return { principal, interest, totalToPay, months, chargedMonths: months, rateBp, adjustment, workedTotal: worked, rows };
}

// Months the commission is charged for. Normally the same as the plan's months, but
// months given as a favour (no extra charge) are not counted.
function chargedOf(plan) {
  return plan.chargedMonths ?? plan.months;
}

// Moves money left over from one month to the NEXT month only.
// Positive delta (paid less): the missing money is added to the next open month.
// Negative delta (paid more): the extra comes off the next open month; if it is more than
// that whole month, the rest comes off the month after, and so on.
// Returns the part that could not be taken off (0 when everything fitted): that money is
// more than everything still to pay, so it is given back.
function spread(rows, fromIndex, delta) {
  const open = rows
    .map((r, i) => i)
    .filter((i) => i >= fromIndex && rows[i].status === 'open');
  if (open.length === 0) return delta;
  if (delta >= 0) {
    rows[open[0]].due += delta;
    return 0;
  }
  let need = -delta;
  for (const i of open) {
    if (need === 0) break;
    const take = Math.min(need, rows[i].due - rows[i].paid);
    rows[i].due -= take;
    need -= take;
  }
  return need;
}

// Copies the rows; a month that was closed with nothing paid into it (it was covered by a
// bigger payment in an earlier month) is made open again with nothing due.
// A month that was missed (not paid, its money moved on) stays closed: that time has passed.
// Open months lose their "carried" mark, because the whole balance is shared again.
function reopenEmptied(rows) {
  return rows.map((r) => {
    if (r.status === 'closed' && r.paid === 0 && !(r.moved > 0)) return { ...r, due: 0, status: 'open', carried: 0 };
    return r.status === 'open' ? { ...r, carried: 0 } : { ...r };
  });
}

// A month whose due date has passed with nothing paid is closed as "not paid", and its
// money is added to the next open month. If that month is also missed, everything moves
// on again, and so on. The last month has no next month: it stays open (late) until it is
// paid or the admin gives more time.
// `date`: months due BEFORE this date are moved (paying on the due date is on time).
// Each row may carry: moved = money moved away from it, carried = money from missed
// months now sitting in it (still unpaid).
export function rollMissed(rows, date) {
  const out = rows.map((r) => ({ ...r }));
  for (let i = 0; i < out.length; i++) {
    const r = out[i];
    if (r.status !== 'open' || r.dueDate >= date) continue;
    const left = r.due - r.paid;
    if (left <= 0) continue;
    const j = out.findIndex((x, k) => k > i && x.status === 'open');
    if (j === -1) break;
    out[j].due += left;
    out[j].carried = (out[j].carried || 0) + left;
    r.moved = (r.moved || 0) + left;
    r.carried = 0;
    r.due = r.paid;
    r.status = 'closed';
  }
  return out;
}

// True when rollMissed would change something.
export function hasMissed(rows, date) {
  return rows.some((r, i) => r.status === 'open' && r.dueDate < date && r.due > r.paid
    && rows.slice(i + 1).some((x) => x.status === 'open'));
}

function closeFinishedRows(rows) {
  for (const row of rows) {
    if (row.status === 'open' && row.due === row.paid) row.status = 'closed';
  }
}

// Applies one customer payment to the schedule.
// Returns { rows, refund }. refund > 0 only when the customer pays more than
// everything that is left.
export function applyPayment(plan, amount) {
  assertWhole(amount, 'Payment');
  if (amount <= 0) throw new Error('Payment must be more than zero');

  const rows = plan.rows.map((r) => ({ ...r }));
  const c = rows.findIndex((r) => r.status === 'open');
  if (c === -1) return { rows, refund: amount };

  const row = rows[c];
  const outstanding = row.due - row.paid;
  const hasLater = rows.slice(c + 1).some((r) => r.status === 'open');
  let refund = 0;

  if (amount <= outstanding) {
    row.paid += amount;
    const short = outstanding - amount;
    if (short === 0) {
      row.status = 'closed';
    } else if (hasLater) {
      // The missing money is added to the next month. Money from missed months that is
      // still not paid keeps its "late" mark in that month.
      const stillLate = Math.max(0, (row.carried || 0) - amount);
      row.due = row.paid;
      row.status = 'closed';
      spread(rows, c + 1, short);
      const next = rows.findIndex((r, i) => i > c && r.status === 'open');
      if (stillLate > 0 && next !== -1) rows[next].carried = (rows[next].carried || 0) + stillLate;
      row.carried = 0;
    }
    // Last month paid short: it stays open until paid or extended.
  } else {
    // Overpaid: this month is complete, the extra comes off the next month (and the
    // month after, if it is more than a whole month).
    const excess = amount - outstanding;
    row.paid = row.due;
    row.status = 'closed';
    refund = hasLater ? spread(rows, c + 1, -excess) : excess;
  }

  closeFinishedRows(rows);
  return { rows, refund };
}

// Money the customer has actually paid toward the installment balance
// (payments minus refunds). Advance is not included.
export function balanceOf(totalToPay, appliedMoney) {
  return totalToPay - appliedMoney;
}

// Early payoff figures.
// Months used = months that got money + the month the payoff is paid in.
// Entitled total = principal plus the commission for those months only (plus any change
// the admin made to the total).
// amountDue > 0: the customer pays this. amountDue < 0: the shop refunds this.
export function payoffFigures(plan, appliedMoney) {
  // Same rule as a normal payment that finishes the account: every month that
  // got money counts, PLUS the month the payoff is paid in (the first open month).
  // Months emptied by bigger payments (closed with nothing paid) are not used.
  const monthsUsed = monthsPaidInto(plan.rows) + (plan.rows.some((r) => r.status === 'open') ? 1 : 0);
  // Never charge for more months than were agreed with a charge (favour months are free).
  const entitledTotal = planTotal(plan, Math.min(monthsUsed, chargedOf(plan)));
  return {
    monthsUsed,
    entitledTotal,
    amountDue: entitledTotal - appliedMoney,
  };
}

// Number of months used: months that received money, plus months that were missed
// (the customer had the item in those months too).
export function monthsPaidInto(rows) {
  return rows.filter((r) => r.status === 'closed' && (r.paid > 0 || r.moved > 0)).length;
}

// Called after a normal payment. If that payment finished the whole account
// before the planned last month (some months were never used), the customer
// pays the commission only for the months used, and the extra is given back.
// appliedAfter: all money paid toward the installments, after this payment.
// Returns null when the account is not finished early.
export function earlyFinishFigures(plan, rows, appliedAfter) {
  if (rows.some((r) => r.status === 'open')) return null;
  const monthsUsed = monthsPaidInto(rows);
  if (monthsUsed >= rows.length) return null;
  const entitledTotal = planTotal(plan, Math.min(monthsUsed, chargedOf(plan)));
  const refund = appliedAfter - entitledTotal;
  if (refund <= 0) return null;
  return { monthsUsed, entitledTotal, refund };
}

// Marks all remaining months as closed after an early payoff.
export function closeAllRows(plan) {
  return plan.rows.map((r) => {
    if (r.status === 'open') return { ...r, due: r.paid, status: 'closed' };
    return { ...r };
  });
}

// Extends the agreement by extra months. The admin chooses:
//  withCharge = true:  the sale's commission % is added for each extra month
//                      (total = principal + R% x charged months).
//  withCharge = false: a favour. The total stays the same; what is left is just
//                      spread over more months.
// Payments already made are subtracted, and the rest is spread over the open months.
// Returns the new rows, the new total, the new months, and the change in total.
export function extendPlan({ plan, extraMonths, startDate, appliedMoney, withCharge = true }) {
  if (!Number.isInteger(extraMonths) || extraMonths < 1 || extraMonths > MAX_EXTEND) {
    throw new Error(`Extra months must be between 1 and ${MAX_EXTEND}`);
  }
  if (plan.totalToPay - appliedMoney <= 0) {
    throw new Error('Nothing is left to pay, so there is nothing to extend');
  }

  const oldMonths = plan.months;
  const newMonths = oldMonths + extraMonths;
  const chargedMonths = chargedOf(plan) + (withCharge ? extraMonths : 0);
  const newTotal = withCharge ? planTotal(plan, chargedMonths) : plan.totalToPay;
  const balance = newTotal - appliedMoney;

  // Months that were emptied by an earlier bigger payment are opened again: the whole
  // balance is shared again below, so that payment is already counted.
  const rows = reopenEmptied(plan.rows);
  for (let no = oldMonths + 1; no <= newMonths; no++) {
    rows.push({
      no,
      dueDate: addMonths(startDate, no),
      due: 0,
      paid: 0,
      status: 'open',
    });
  }
  const openIndexes = rows.map((r, i) => i).filter((i) => rows[i].status === 'open');
  const shares = splitEvenly(balance, openIndexes.length);
  openIndexes.forEach((i, k) => {
    rows[i].due = rows[i].paid + shares[k];
  });

  return {
    rows,
    totalToPay: newTotal,
    months: newMonths,
    chargedMonths,
    interest: newTotal - plan.principal,
    change: newTotal - plan.totalToPay,
  };
}

// Customer wants to finish in fewer months. The commission is charged only for the new,
// shorter time: total = principal + R% x new months (months given as a favour are
// removed first). Payments already made are subtracted and the rest is spread over
// the open months that are kept. Months already paid can never be removed.
export function shortenPlan({ plan, fewerMonths, appliedMoney }) {
  if (!Number.isInteger(fewerMonths) || fewerMonths < 1) {
    throw new Error('Fewer months must be 1 or more');
  }
  if (plan.totalToPay - appliedMoney <= 0) {
    throw new Error('Nothing is left to pay, so the months cannot be changed');
  }
  const newMonths = plan.months - fewerMonths;
  const keep = reopenEmptied(plan.rows.filter((r) => r.no <= newMonths));
  const removed = plan.rows.filter((r) => r.no > newMonths);
  const lowest = lowestMonths(plan);
  if (newMonths < lowest || removed.some((r) => r.paid > 0) || !keep.some((r) => r.status === 'open')) {
    throw new Error(`The plan cannot be shorter than ${lowest} month(s): those months are already paid or being paid`);
  }
  const chargedMonths = Math.min(chargedOf(plan), newMonths);
  const newTotal = planTotal(plan, chargedMonths);
  const balance = newTotal - appliedMoney;
  if (balance <= 0) {
    throw new Error('The customer has already paid the total for that many months. Use "Pay everything now" instead');
  }
  const rows = keep.map((r) => ({ ...r }));
  const openIndexes = rows.map((r, i) => i).filter((i) => rows[i].status === 'open');
  // Money already paid into an open month stays there; the balance is shared on top.
  const shares = splitEvenly(balance, openIndexes.length);
  openIndexes.forEach((i, k) => {
    rows[i].due = rows[i].paid + shares[k];
  });
  return {
    rows,
    totalToPay: newTotal,
    months: newMonths,
    chargedMonths,
    interest: newTotal - plan.principal,
    change: newTotal - plan.totalToPay,
    lowest,
  };
}

// Lowest number of months a plan can be cut to: every month that is paid (or closed),
// plus one open month to hold what is still owed.
export function lowestMonths(plan) {
  // Months emptied by a bigger payment (closed with nothing paid) are not counted as used.
  const lastUsed = plan.rows.reduce((a, r) => (r.paid > 0 || r.moved > 0 ? Math.max(a, r.no) : a), 0);
  return Math.max(1, lastUsed + (plan.rows.some((r) => r.no > lastUsed && r.status === 'open') ? 1 : 0));
}

// The month the customer must pay next: its number, due date and amount still owed.
export function currentInstallment(rows) {
  const row = rows.find((r) => r.status === 'open');
  if (!row) return null;
  return { no: row.no, dueDate: row.dueDate, amount: row.due - row.paid };
}

// Everything that should have been paid by `today` and is not paid yet:
// all open months whose due date is today or earlier.
// Months that were missed (their money moved to the next month and is still not paid)
// count too: the customer stays late until that money is paid.
// `missed` = missed months, `since` = due date of the first month not paid on time.
export function dueByDate(rows, today) {
  const late = rows.filter((r) => r.status === 'open' && r.dueDate <= today);
  let months = late.length;
  let amount = late.reduce((a, r) => a + (r.due - r.paid), 0);
  let missed = 0;
  let since = late.length ? late[0].dueDate : null;
  const firstIdx = rows.findIndex((r) => r.status === 'open');
  const first = rows[firstIdx];
  if (first && (first.carried || 0) > first.paid) {
    for (let k = firstIdx - 1; k >= 0 && rows[k].moved > 0; k--) { missed++; since = rows[k].dueDate; }
    // Missed money that was then paid only in part: still at least one month behind.
    if (missed === 0 && firstIdx > 0) { missed = 1; since = rows[firstIdx - 1].dueDate; }
    months += missed;
    if (first.dueDate > today) amount += first.carried - first.paid;
  }
  return { months, amount, missed, since };
}
