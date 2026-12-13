// Installment rules engine (simple 4% per month, full recalculation on extension).
// Pure functions only: no database, no browser code. The same file runs on
// the server (when saving) and in the browser (for the live preview), so the
// preview can never disagree with what gets saved.
//
// Rules:
// 1. Principal = cash price minus advance. Advance is optional.
// 2. Total for N months = principal + 4% of the ORIGINAL principal for each month.
//    Simple interest, never compounded:
//        total = principal + (principal x 4 x N / 100)   (rounded to the whole minor unit)
//    Interest = total - principal.
// 3. Monthly dues split the total evenly. The last month takes any leftover.
// 4. Short payment: the shortfall is spread across all remaining open months.
// 5. Over payment: the extra is taken off all remaining open months. Any extra
//    that cannot be taken off is refunded.
// 6. Early payoff: the total is recalculated for the months actually paid
//    (principal + 4% of principal x monthsPaid). The difference is collected or refunded in cash.
// 7. Extension: the total is recalculated from the ORIGINAL principal for the NEW
//    total number of months. Payments already made are subtracted, and the
//    remaining balance is spread over the open months.
//
// All amounts are integer minor units (see money.js).

export const RATE_PERCENT = 4;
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

// Total to pay: principal plus 4% of the ORIGINAL principal for each month.
// Simple interest, not compounded: total = principal + principal x 4% x months.
export function totalFor(principal, months) {
  return principal + Math.round((principal * RATE_PERCENT * months) / 100);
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
export function createPlan({ cashPrice, advance = 0, months, startDate }) {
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
  const principal = cashPrice - advance;
  const totalToPay = totalFor(principal, months);
  const interest = totalToPay - principal;
  const dues = splitEvenly(totalToPay, months);
  const rows = dues.map((due, i) => ({
    no: i + 1,
    dueDate: addMonths(startDate, i + 1),
    due,
    paid: 0,
    status: 'open',
  }));
  return { principal, interest, totalToPay, months, chargedMonths: months, rows };
}

// Months the 4% is charged for. Normally the same as the plan's months, but
// months given as a favour (no extra charge) are not counted.
function chargedOf(plan) {
  return plan.chargedMonths ?? plan.months;
}

// Adds `delta` to the due of every open row from index `fromIndex` onward.
// Positive delta: the share is added evenly.
// Negative delta: the share is taken off evenly, never below what is already paid.
// Returns the part that could not be taken off (0 when everything fitted).
function spread(rows, fromIndex, delta) {
  if (delta >= 0) {
    const open = rows
      .map((r, i) => i)
      .filter((i) => i >= fromIndex && rows[i].status === 'open');
    if (open.length === 0) return delta;
    const base = Math.floor(delta / open.length);
    const remainder = delta - base * open.length;
    open.forEach((i, k) => {
      rows[i].due += base + (k === open.length - 1 ? remainder : 0);
    });
    return 0;
  }

  let need = -delta;
  while (need > 0) {
    const withRoom = rows
      .map((r, i) => i)
      .filter((i) => i >= fromIndex && rows[i].status === 'open' && rows[i].due > rows[i].paid);
    if (withRoom.length === 0) break;
    const share = Math.max(1, Math.floor(need / withRoom.length));
    for (const i of withRoom) {
      if (need === 0) break;
      const room = rows[i].due - rows[i].paid;
      const take = Math.min(share, room, need);
      rows[i].due -= take;
      need -= take;
    }
  }
  return need;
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
      // The shortfall moves to the remaining months.
      row.due = row.paid;
      row.status = 'closed';
      spread(rows, c + 1, short);
    }
    // Last month paid short: it stays open until paid or extended.
  } else {
    // Overpaid: this month is complete, the extra reduces the remaining months.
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
// Months used = how many monthly installments were settled (every paid month counts).
// Entitled total = principal plus 4% of the original principal for those months only.
// amountDue > 0: the customer pays this. amountDue < 0: the shop refunds this.
export function payoffFigures(plan, appliedMoney) {
  // A month counts as used only if money was paid into it. Months that were
  // emptied by bigger payments (closed with nothing paid) are not used.
  const monthsUsed = monthsPaidInto(plan.rows);
  // Never charge 4% for more months than were agreed with a charge (favour months are free).
  const entitledTotal = totalFor(plan.principal, Math.min(monthsUsed, chargedOf(plan)));
  return {
    monthsUsed,
    entitledTotal,
    amountDue: entitledTotal - appliedMoney,
  };
}

// Number of months that received money.
export function monthsPaidInto(rows) {
  return rows.filter((r) => r.status === 'closed' && r.paid > 0).length;
}

// Called after a normal payment. If that payment finished the whole account
// before the planned last month (some months were never used), the customer
// pays 4% only for the months used, and the extra is given back.
// appliedAfter: all money paid toward the installments, after this payment.
// Returns null when the account is not finished early.
export function earlyFinishFigures(plan, rows, appliedAfter) {
  if (rows.some((r) => r.status === 'open')) return null;
  const monthsUsed = monthsPaidInto(rows);
  if (monthsUsed >= rows.length) return null;
  const entitledTotal = totalFor(plan.principal, Math.min(monthsUsed, chargedOf(plan)));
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
//  withCharge = true:  4% of the ORIGINAL principal is added for each extra month
//                      (total = principal + 4% x charged months).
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
  const newTotal = withCharge ? totalFor(plan.principal, chargedMonths) : plan.totalToPay;
  const balance = newTotal - appliedMoney;

  const rows = plan.rows.map((r) => ({ ...r }));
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

// Customer wants to finish in fewer months. The 4% is charged only for the new,
// shorter time: total = principal + 4% x new months (months given as a favour are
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
  const keep = plan.rows.filter((r) => r.no <= newMonths);
  const removed = plan.rows.filter((r) => r.no > newMonths);
  const lowest = lowestMonths(plan);
  if (newMonths < lowest || removed.some((r) => r.paid > 0) || !keep.some((r) => r.status === 'open')) {
    throw new Error(`The plan cannot be shorter than ${lowest} month(s): those months are already paid or being paid`);
  }
  const chargedMonths = Math.min(chargedOf(plan), newMonths);
  const newTotal = totalFor(plan.principal, chargedMonths);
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
  const lastUsed = plan.rows.reduce((a, r) => (r.paid > 0 || r.status === 'closed' ? Math.max(a, r.no) : a), 0);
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
export function dueByDate(rows, today) {
  const late = rows.filter((r) => r.status === 'open' && r.dueDate <= today);
  return { months: late.length, amount: late.reduce((a, r) => a + (r.due - r.paid), 0) };
}
