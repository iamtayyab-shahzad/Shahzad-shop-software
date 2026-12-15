// Reports for any dates: sales, money in and out, profit, and what is owed.
// "Download" saves a spreadsheet file (CSV, opens in Excel). It works with no internet.
import { get, html, $, rs, money, niceDate, today, monthStart, addDaysIso, readRange, showError } from '../lib.js';
import { numberCard } from './home.js';

function lastMonthRange(t) {
  const [y, m] = t.split('-').map(Number);
  const py = m === 1 ? y - 1 : y;
  const pm = m === 1 ? 12 : m - 1;
  const last = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const mm = String(pm).padStart(2, '0');
  return [`${py}-${mm}-01`, `${py}-${mm}-${String(last).padStart(2, '0')}`];
}

function csv(rows) {
  return rows.map((r) => r.map((c) => {
    const s = String(c ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }).join(',')).join('\r\n');
}
function download(name, text) {
  const blob = new Blob(['﻿' + text], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export async function render(el) {
  const t = today();
  el.innerHTML = html`
    <div class="title-row"><h1>Reports</h1>
      <div class="no-print"><button type="button" class="secondary" id="csv">Download (Excel)</button>
        <button type="button" class="secondary" onclick="window.print()">Print</button></div></div>
    <div class="card no-print">
      <div class="row">
        <button type="button" class="secondary" data-range="today">Today</button>
        <button type="button" class="secondary" data-range="yesterday">Yesterday</button>
        <button type="button" class="secondary" data-range="month">This month</button>
        <button type="button" class="secondary" data-range="lastmonth">Last month</button>
        <label>From<input type="date" id="from" value="${t}"></label>
        <label>To<input type="date" id="to" value="${t}"></label>
      </div>
    </div>
    <div id="out"></div>`.s;

  let last = null;
  const load = async () => {
    const { from, to } = readRange();
    const data = await get(`/api/reports?from=${from}&to=${to}`);
    last = data;
    const s = data.summary;
    $('#out').innerHTML = html`
      <h2>${from === to ? niceDate(from) : `${niceDate(from)} to ${niceDate(to)}`}</h2>
      <div class="card"><h3>Sales</h3><div class="nums">
        ${numberCard('Number of sales', String(s.salesCount), s.returnedCount ? `Not counting ${s.returnedCount} returned` : '')}
        ${numberCard('Cash sales', rs(s.cashSalesValue))}
        ${numberCard('Installment sales', rs(s.installmentSalesValue), 'Advance + total to pay in months')}
        ${numberCard('Profit on sales', rs(s.profit), 'On the day of each sale (returns and month changes included)', s.profit < 0 ? 'bad' : 'good')}
        ${numberCard('Profit after expenses', rs(s.netProfit), `Profit on sales minus expenses ${rs(s.expenses)}`, s.netProfit < 0 ? 'bad' : 'good')}
      </div></div>
      <div class="card"><h3>Money in and out (cash in hand)</h3>
        <table class="sum">
          <tr><td>Money received (cash sales, advances, installments)</td><td class="r">${rs(s.cashIn + s.refunds)}</td></tr>
          <tr><td>Money given back to customers</td><td class="r">- ${rs(s.refunds)}</td></tr>
          <tr><td>Expenses</td><td class="r">- ${rs(s.expenses)}</td></tr>
          <tr><td>Paid for stock at purchase time</td><td class="r">- ${rs(s.stockBoughtPaid)}</td></tr>
          <tr><td>Paid to suppliers (old credit, minus money they gave back)</td><td class="r">${s.supplierPaid < 0 ? `+ ${rs(-s.supplierPaid)}` : `- ${rs(s.supplierPaid)}`}</td></tr>
          <tr class="strong"><td>Cash left (in minus out)</td><td class="r big-num ${s.netCash < 0 ? 'bad-text' : ''}">${rs(s.netCash)}</td></tr>
        </table>
        ${s.supplierReturns > 0 ? html`<p class="muted">Goods sent back to suppliers: ${rs(s.supplierReturns)} (taken off what the shop owes them).</p>` : ''}
        <p class="muted">Profit and cash are different: with installments, profit is counted on the sale day but the money comes month by month.</p>
      </div>
      <div class="card"><h3>Right now</h3><div class="nums">
        ${numberCard('Customers still owe', rs(s.receivables))}
        ${numberCard('Shop owes suppliers', rs(s.supplierOwed))}
        ${numberCard('Goods in shop (bought price)', rs(s.stockAtCost))}
        ${numberCard('Stock (cash price)', rs(s.stockAtPrice))}
      </div></div>
      <div class="card"><h3>Sales list</h3>${data.sales.length ? html`<table class="table">
        <thead><tr><th>#</th><th>Date</th><th>Customer</th><th>Type</th><th class="r">Cash price</th><th class="r">Total to pay</th><th class="r">Cost</th><th class="r">Profit</th></tr></thead>
        <tbody>${data.sales.map((x) => html`<tr><td><a href="#/sale/${x.id}">${x.id}</a></td><td>${niceDate(x.sale_date)}</td>
          <td>${x.customer_name || 'Walk-in'}</td><td>${x.sale_type === 'cash' ? 'Cash' : 'Installments'}${x.returned_on ? html` <span class="pill muted">Returned</span>` : ''}</td>
          <td class="r">${rs(x.cash_total)}</td><td class="r">${rs(x.total_to_pay)}</td><td class="r">${rs(x.cost_total)}</td>
          <td class="r">${rs(x.profit)}</td></tr>`)}</tbody></table>`
        : html`<p class="muted">No sales.</p>`}</div>
      <div class="card"><h3>Expenses list</h3>${data.expenses.length ? html`<table class="table">
        <thead><tr><th>Date</th><th>What for</th><th class="r">Amount</th></tr></thead>
        <tbody>${data.expenses.map((x) => html`<tr><td>${niceDate(x.expense_date)}</td><td>${x.title}</td><td class="r">${rs(x.amount)}</td></tr>`)}</tbody></table>`
        : html`<p class="muted">No expenses.</p>`}</div>`.s;
  };

  const set = (from, to) => { $('#from').value = from; $('#to').value = to; return load(); };
  el.querySelectorAll('[data-range]').forEach((b) => {
    b.onclick = () => {
      const r = b.dataset.range;
      if (r === 'today') return set(t, t);
      if (r === 'yesterday') { const y = addDaysIso(t, -1); return set(y, y); }
      if (r === 'month') return set(monthStart(t), t);
      const [f, l] = lastMonthRange(t);
      return set(f, l);
    };
  });
  $('#from').onchange = () => load().catch(showError);
  $('#to').onchange = () => load().catch(showError);

  $('#csv').onclick = () => {
    if (!last) return;
    const s = last.summary;
    const rows = [
      ['Report', `${s.from} to ${s.to}`], [],
      ['Number of sales', s.salesCount], ['Cash sales', money(s.cashSalesValue)],
      ['Installment sales', money(s.installmentSalesValue)], ['Profit on sales', money(s.profit)], ['Expenses', money(s.expenses)], ['Profit after expenses', money(s.netProfit)],
      ['Money received', money(s.cashIn + s.refunds)], ['Given back to customers', money(s.refunds)],
      ['Paid for stock', money(s.stockBoughtPaid)],
      ['Paid to suppliers', money(s.supplierPaid)], ['Cash left', money(s.netCash)],
      ['Customers still owe', money(s.receivables)], ['Shop owes suppliers', money(s.supplierOwed)],
      ['Goods in shop (bought price)', money(s.stockAtCost)], [],
      ['Sale #', 'Date', 'Customer', 'Type', 'Cash price', 'Total to pay', 'Cost', 'Profit', 'Returned on'],
      ...last.sales.map((x) => [x.id, x.sale_date, x.customer_name || 'Walk-in', x.sale_type,
        money(x.cash_total), money(x.total_to_pay), money(x.cost_total), money(x.profit), x.returned_on || '']),
      [], ['Expense date', 'What for', 'Amount'],
      ...last.expenses.map((x) => [x.expense_date, x.title, money(x.amount)]),
    ];
    download(`shop-report-${s.from}-to-${s.to}.csv`, csv(rows));
  };

  await load();
}
