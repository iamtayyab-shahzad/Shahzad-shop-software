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

const SALE_FILTERS = [
  ['running', 'Running installments'],
  ['completed', 'Completed installments'],
  ['both', 'Running + completed'],
  ['cash', 'Cash sales'],
  ['returned', 'Returned items'],
  ['all', 'All sales'],
];
const STATUS_PILL = {
  running: ['Running', 'warn'],
  completed: ['Completed', 'good'],
  cash: ['Cash - paid', 'good'],
  returned: ['Returned', 'muted'],
};
const SALES_FILTER_KEY = 'shop.salesFilter';

export async function renderSales(el) {
  const saved = sessionStorage.getItem(SALES_FILTER_KEY) || 'running';
  el.innerHTML = html`
    <h1>Sales</h1>
    <div class="card sales-bar">
      <div class="seg" id="status">${SALE_FILTERS.map(([v, t]) => html`<button type="button" class="seg-btn ${v === saved ? 'on' : ''}" data-v="${v}">${t}</button>`)}</div>
      <div class="sales-tools">
        <div class="search-box"><span aria-hidden="true">&#128269;</span>
          <input type="text" id="search" placeholder="Search name, phone, sale # or item"></div>
        <label class="mini">From<input type="date" id="from"></label>
        <label class="mini">To<input type="date" id="to"></label>
        <button type="button" class="link" id="clear-dates" title="Show sales of any date">Any date</button>
      </div>
    </div>
    <div class="card">
      <div id="count" class="sales-count"></div>
      <div id="list"></div>
    </div>`.s;
  let status = saved;
  const load = async () => {
    let from = $('#from').value;
    let to = $('#to').value;
    if (from && to && from > to) {
      [from, to] = [to, from];
      $('#from').value = from;
      $('#to').value = to;
    }
    sessionStorage.setItem(SALES_FILTER_KEY, status);
    const params = new URLSearchParams({ status, q: $('#search').value.trim() });
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    const { sales } = await get(`/api/sales?${params}`);
    const label = SALE_FILTERS.find(([v]) => v === status)[1];
    const owed = sales.reduce((a, s) => a + s.balance, 0);
    $('#count').innerHTML = html`<span>${label}: <b>${sales.length}</b></span>${owed ? html`<span>Still to receive: <b>${rs(owed)}</b></span>` : ''}`.s;
    $('#list').innerHTML = sales.length ? html`<table class="table">
      <thead><tr><th>#</th><th>Date</th><th>Customer</th><th>Items</th><th>Status</th>
        <th class="r">Total to pay</th><th class="r">Paid</th><th class="r">Left to pay</th><th></th></tr></thead>
      <tbody>${sales.map((s) => {
        const [text, kind] = STATUS_PILL[s.status];
        return html`<tr><td>${s.id}</td><td>${niceDate(s.sale_date)}</td>
          <td>${s.customer_name || 'Walk-in'}${s.customer_phone ? html`<div class="muted small-text">${s.customer_phone}</div>` : ''}</td>
          <td class="small-text">${s.items}</td>
          <td><span class="pill ${kind}">${text}</span><div class="muted small-text">${s.sale_type === 'cash' ? 'Cash' : 'Installments'}</div></td>
          <td class="r">${rs(s.total_to_pay)}</td><td class="r">${rs(s.paid)}</td>
          <td class="r">${s.balance ? html`<b>${rs(s.balance)}</b>` : '-'}</td>
          <td><a class="btn small" href="#/sale/${s.id}">Open</a></td></tr>`;
      })}</tbody></table>`.s
      : '<p class="muted">No sales found. Try another choice in "Show", clear the search, or clear the dates.</p>';
  };
  const run = () => load().catch(showError);
  $('#status').querySelectorAll('.seg-btn').forEach((b) => {
    b.onclick = () => {
      status = b.dataset.v;
      $('#status').querySelectorAll('.seg-btn').forEach((x) => x.classList.toggle('on', x === b));
      run();
    };
  });
  $('#from').onchange = run;
  $('#to').onchange = run;
  let timer;
  $('#search').oninput = () => { clearTimeout(timer); timer = setTimeout(run, 250); };
  $('#search').onkeydown = (e) => { if (e.key === 'Enter') run(); };
  $('#clear-dates').onclick = () => { $('#from').value = ''; $('#to').value = ''; run(); };
  await load();
}
