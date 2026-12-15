// Home: today's numbers, who must pay today, who is late, and big buttons.
import { get, html, rs, niceDate, statusPill } from '../lib.js';

export function numberCard(label, value, hint, kind = '') {
  return html`<div class="num ${kind}"><div class="num-label">${label}</div>
    <div class="num-value">${value}</div>${hint ? html`<div class="num-hint">${hint}</div>` : ''}</div>`;
}

export function dueTable(items, { empty = 'Nobody.' } = {}) {
  if (!items.length) return html`<p class="muted">${empty}</p>`;
  return html`<table class="table">
    <thead><tr><th>Customer</th><th>Phone</th><th>Month</th><th>Due date</th><th class="r">To pay now</th><th class="r">Total left</th><th></th><th></th></tr></thead>
    <tbody>${items.map((i) => html`<tr>
      <td>${i.customerName || '-'}</td><td>${i.customerPhone || ''}</td>
      <td>${i.status === 'overdue' && i.lateMonths > 0 ? `${i.lateMonths} month${i.lateMonths > 1 ? 's' : ''} late` : i.monthNo ? `Month ${i.monthNo}` : ''}</td><td>${niceDate(i.dueDate)}</td>
      <td class="r strong">${rs(i.amountDue)}</td><td class="r">${rs(i.balance)}</td>
      <td>${statusPill(i.status)}</td>
      <td><a class="btn small" href="#/sale/${i.saleId}">Open</a></td></tr>`)}</tbody></table>`;
}

export async function render(el) {
  const data = await get('/api/home');
  const t = data.today;
  const due = data.due;
  el.innerHTML = html`
    <h1>Today, ${niceDate(due.today)}</h1>
    <div class="big-buttons">
      <a class="big-btn" href="#/sale/new">New Sale</a>
      <a class="big-btn" href="#/pay">Receive Payment</a>
      <a class="big-btn light" href="#/expenses">Add Expense</a>
      <a class="big-btn light" href="#/purchase">Add Stock</a>
    </div>
    <div class="nums home-nums">
      ${numberCard('Sales today', String(t.salesCount))}
      ${numberCard('Money received today', rs(t.cashIn), 'From sales, advances and installments')}
      ${numberCard('Expenses today', rs(t.expenses))}
      ${numberCard('Profit today (after expenses)', rs(t.netProfit), `Sales profit ${rs(t.profit)} minus expenses ${rs(t.expenses)}`, t.netProfit < 0 ? 'bad' : 'good')}
      ${numberCard('Customers still owe', rs(t.receivables))}
      ${numberCard('Late payments', String(due.overdue.length), 'Customers who missed a month', due.overdue.length ? 'bad' : '')}
      ${numberCard('Shop owes suppliers', rs(t.supplierOwed))}
      ${numberCard('Goods in shop (bought price)', rs(t.stockAtCost), `${t.stockUnits} items. At cash price: ${rs(t.stockAtPrice)}`)}
    </div>
    <div class="card">
      <h2>Must pay today (${due.dueToday.length})</h2>
      ${dueTable(due.dueToday, { empty: 'Nobody has a payment due today.' })}
    </div>
    <div class="card">
      <h2>Late payments (${due.overdue.length})</h2>
      ${dueTable(due.overdue, { empty: 'No late payments. Good!' })}
    </div>`.s;
}
