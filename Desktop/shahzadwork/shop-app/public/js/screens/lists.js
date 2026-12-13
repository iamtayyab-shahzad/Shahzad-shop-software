// Receive Payment (find the customer's running account), Due List, and Sales list.
import { get, html, $, rs, niceDate, today, monthStart, readRange, showError } from '../lib.js';
import { dueTable } from './home.js';

export async function renderPay(el) {
  const due = await get('/api/due');
  el.innerHTML = html`
    <h1>Receive Payment</h1>
    <div class="card">
      <label>Find the customer<input type="text" id="find" placeholder="Type name or phone" autofocus></label>
      <div id="list"></div>
    </div>`.s;
  const show = () => {
    const q = $('#find').value.trim().toLowerCase();
    const items = due.items.filter((i) => !q
      || (i.customerName || '').toLowerCase().includes(q) || (i.customerPhone || '').includes(q));
    $('#list').innerHTML = dueTable(items, {
      empty: due.items.length ? 'No running account matches this name.' : 'No customer has a running installment account.',
    }).s;
  };
  $('#find').oninput = show;
  show();
  $('#find').focus();
}

export async function renderDue(el) {
  const due = await get('/api/due');
  const upcoming = due.items.filter((i) => i.status === 'upcoming');
  el.innerHTML = html`
    <h1>Due List</h1>
    <div class="card"><h2>Must pay today (${due.dueToday.length})</h2>${dueTable(due.dueToday, { empty: 'Nobody today.' })}</div>
    <div class="card"><h2>Late (${due.overdue.length})</h2>
      <p class="muted">"Time finished" means all months have passed and money is still left. Open the sale to give more time.</p>
      ${dueTable(due.overdue, { empty: 'No late payments.' })}</div>
    <div class="card"><h2>Coming next (${upcoming.length})</h2>${dueTable(upcoming, { empty: 'Nothing coming.' })}</div>`.s;
}

export async function renderSales(el) {
  el.innerHTML = html`
    <h1>Sales</h1>
    <div class="card">
      <div class="row">
        <label>From<input type="date" id="from" value="${monthStart(today())}"></label>
        <label>To<input type="date" id="to" value="${today()}"></label>
      </div>
      <div id="list"></div>
    </div>`.s;
  const load = async () => {
    const { from, to } = readRange();
    const { sales } = await get(`/api/sales?from=${from}&to=${to}`);
    $('#list').innerHTML = sales.length ? html`<table class="table">
      <thead><tr><th>#</th><th>Date</th><th>Customer</th><th>Type</th><th class="r">Cash price</th><th class="r">Total to pay</th><th></th></tr></thead>
      <tbody>${sales.map((s) => html`<tr><td>${s.id}</td><td>${niceDate(s.sale_date)}</td><td>${s.customer_name || 'Walk-in'}</td>
        <td>${s.sale_type === 'cash' ? 'Cash' : 'Installments'}${s.returned_on ? html` <span class="pill muted">Returned</span>` : ''}</td><td class="r">${rs(s.cash_total)}</td>
        <td class="r">${rs(s.total_to_pay)}</td><td><a class="btn small" href="#/sale/${s.id}">Open</a></td></tr>`)}</tbody></table>`.s
      : '<p class="muted">No sales in these dates.</p>';
  };
  $('#from').onchange = () => load().catch(showError);
  $('#to').onchange = () => load().catch(showError);
  await load();
}
