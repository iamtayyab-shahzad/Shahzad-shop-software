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
  return { principal, interest, totalToPay, months, rows };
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
  const monthsUsed = plan.rows.filter((r) => r.status === 'closed').length;
  const entitledTotal = totalFor(plan.principal, monthsUsed);
  return {
    monthsUsed,
    entitledTotal,
    amountDue: entitledTotal - appliedMoney,
  };
}

// Marks all remaining months as closed after an early payoff.
export function closeAllRows(plan) {
  return plan.rows.map((r) => {
    if (r.status === 'open') return { ...r, due: r.paid, status: 'closed' };
    return { ...r };
  });
}

// Extends the agreement by extra months and recalculates the whole total.
// The new total is built from the ORIGINAL principal for the NEW number of months.
// Payments already made are subtracted, and the rest is spread over the open months.
// Returns the new rows, the new total, the new months, and the change in total.
export function extendPlan({ plan, extraMonths, startDate, appliedMoney }) {
  if (!Number.isInteger(extraMonths) || extraMonths < 1 || extraMonths > MAX_EXTEND) {
    throw new Error(`Extra months must be between 1 and ${MAX_EXTEND}`);
  }
  if (plan.totalToPay - appliedMoney <= 0) {
    throw new Error('Nothing is left to pay, so there is nothing to extend');
  }

  const oldMonths = plan.months;
  const newMonths = oldMonths + extraMonths;
  const newTotal = totalFor(plan.principal, newMonths);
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
    interest: newTotal - plan.principal,
    change: newTotal - plan.totalToPay,
  };
}

// The month the customer must pay next: its number, due date and amount still owed.
export function currentInstallment(rows) {
  const row = rows.find((r) => r.status === 'open');
  if (!row) return null;
  return { no: row.no, dueDate: row.dueDate, amount: row.due - row.paid };
}
