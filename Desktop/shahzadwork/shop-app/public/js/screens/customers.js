// Customers: search, add, and one customer's details with all their sales.
import { get, post, put, html, $, rs, niceDate, act, toast, val, go, statusPill, backLink } from '../lib.js';

const FIELDS = [
  ['name', 'Name *'], ['phone', 'Phone *'], ['idCard', 'ID card number'],
  ['address', 'Address'], ['guarantorName', 'Guarantor name'], ['guarantorPhone', 'Guarantor phone'],
];

function form(values = {}) {
  return html`<div class="grid3">${FIELDS.map(([k, label]) => html`<label>${label}
    <input type="text" data-field="${k}" value="${values[k] || ''}"></label>`)}</div>`;
}
function readForm(root) {
  const out = {};
  FIELDS.forEach(([k]) => { out[k] = val(`[data-field="${k}"]`, root); });
  return out;
}

export async function renderList(el) {
  el.innerHTML = html`
    <h1>Customers</h1>
    <div class="card">
      <div class="row"><input type="text" id="q" class="grow" placeholder="Search by name, phone or ID card">
        <button type="button" class="secondary" id="show-add">+ Add customer</button></div>
      <div id="add" class="subcard" hidden><h3>New customer</h3>${form()}<button type="button" id="save">Save customer</button></div>
      <div id="list"></div>
    </div>`.s;
  const load = async () => {
    const { customers } = await get(`/api/customers?q=${encodeURIComponent($('#q').value.trim())}`);
    $('#list').innerHTML = customers.length ? html`<table class="table">
      <thead><tr><th>Name</th><th>Phone</th><th>ID card</th><th></th></tr></thead>
      <tbody>${customers.map((c) => html`<tr><td>${c.name}</td><td>${c.phone || ''}</td><td>${c.id_card || ''}</td>
        <td><a class="btn small" href="#/customer/${c.id}">Open</a></td></tr>`)}</tbody></table>`.s
      : '<p class="muted">No customers found.</p>';
  };
  let timer;
  $('#q').oninput = () => { clearTimeout(timer); timer = setTimeout(load, 200); };
  $('#show-add').onclick = () => { $('#add').hidden = !$('#add').hidden; };
  $('#save').onclick = (e) => act(e.target, async () => {
    const { id } = await post('/api/customers', readForm($('#add')));
    toast('Customer saved');
    go(`#/customer/${id}`);
  });
  await load();
}

export async function renderDetail(el, id) {
  const c = await get(`/api/customers/${id}`);
  const owed = c.sales.filter((s) => s.saleType === 'installment').reduce((a, s) => a + Math.max(0, s.balance), 0);
  el.innerHTML = html`
    ${backLink("#/customers")}
    <div class="title-row"><h1>${c.name}</h1><a class="btn" href="#/sale/new">New Sale</a></div>
    <div class="nums">
      <div class="num"><div class="num-label">Still owes</div><div class="num-value">${rs(owed)}</div></div>
      <div class="num"><div class="num-label">Sales</div><div class="num-value">${c.sales.length}</div></div>
    </div>
    <div class="card"><h2>Details</h2>
      <div id="edit">${form({
        name: c.name, phone: c.phone, idCard: c.id_card, address: c.address,
        guarantorName: c.guarantor_name, guarantorPhone: c.guarantor_phone,
      })}</div>
      <button type="button" id="save" class="secondary">Save changes</button></div>
    <div class="card"><h2>Sales</h2>
      ${c.sales.length ? html`<table class="table"><thead><tr><th>#</th><th>Date</th><th>Items</th><th>Type</th>
        <th class="r">Total</th><th class="r">Still to pay</th><th></th><th></th></tr></thead>
        <tbody>${c.sales.map((s) => html`<tr><td>${s.id}</td><td>${niceDate(s.saleDate)}</td>
          <td>${s.items.map((i) => `${i.product_name} - ${i.variant_name}`).join(', ')}</td>
          <td>${s.saleType === 'cash' ? 'Cash' : `${s.months} months`}</td>
          <td class="r">${rs(s.saleType === 'cash' ? s.cashTotal : s.totalToPay)}</td>
          <td class="r">${s.saleType === 'cash' ? '-' : rs(Math.max(0, s.balance))}</td>
          <td>${s.saleType === 'cash' ? '' : statusPill(s.status)}</td>
          <td><a class="btn small" href="#/sale/${s.id}">Open</a></td></tr>`)}</tbody></table>`
        : html`<p class="muted">No sales yet.</p>`}</div>`.s;
  $('#save').onclick = (e) => act(e.target, async () => {
    await put(`/api/customers/${id}`, readForm($('#edit')));
    toast('Saved');
    await renderDetail(el, id);
  });
}
