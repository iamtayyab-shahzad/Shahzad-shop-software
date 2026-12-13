// New Sale: pick items, choose cash or installments, see the full calculation
// before saving. The preview uses the SAME rules file as the saving code
// (shared/engine.js), so what you see is exactly what gets saved.
import { createPlan, RATE_PERCENT, MAX_MONTHS } from '/shared/engine.js';
import {
  get, post, html, $, $$, rs, readMoney, moneyInput, readWhole, today, niceDate, act, toast, go, ApiError, thumb, readDate,
} from '../lib.js';
import { customerPicker } from './customer-picker.js';

export async function render(el) {
  const { variants } = await get('/api/sellable');
  const lines = []; // { variant, qty, price } price in minor units
  let customer = null;

  el.innerHTML = html`
    <h1>New Sale</h1>
    ${variants.length ? '' : html`<div class="status warn">There are no products yet. First add products in
      <a href="#/products">Products</a> and their stock in <a href="#/purchase">Add Stock</a>.</div>`}
    <div class="card">
      <h2>1. Items</h2>
      <div class="row">
        <span id="pick-thumb">${thumb(0, null, 'md')}</span>
        <select id="pick-variant" class="grow">
          <option value="">Choose an item...</option>
          ${variants.map((v) => html`<option value="${v.id}" ${v.stock <= 0 ? 'disabled' : ''}>
            ${v.category_name} / ${v.product_name} - ${v.variant_name} | ${rs(v.cash_price)} | stock ${v.stock}${v.stock <= 0 ? ' (none left)' : ''}</option>`)}
        </select>
        <button type="button" id="add-line">Add item</button>
      </div>
      <div id="lines"></div>
    </div>

    <div class="card">
      <h2>2. How will the customer pay?</h2>
      <div class="choice">
        <label class="radio"><input type="radio" name="type" value="cash" checked> Cash (full payment now)</label>
        <label class="radio"><input type="radio" name="type" value="installment"> Installments</label>
      </div>
      <div id="inst-fields" hidden>
        <div class="grid3">
          <label>Advance paid now (can be 0)<input type="text" id="advance" inputmode="decimal" value="0"></label>
          <label>Number of months (1 to ${MAX_MONTHS})<input type="number" id="months" min="1" max="${MAX_MONTHS}" value="6"></label>
        </div>
        <p class="muted">Rule: ${RATE_PERCENT}% of the remaining amount is added for each month.</p>
      </div>
      <label>Sale date<input type="date" id="sale-date" value="${today()}"></label>
    </div>

    <div class="card">
      <h2>3. Customer <span id="cust-hint" class="muted small-text">(not needed for cash)</span></h2>
      <div id="customer-box"></div>
    </div>

    <div class="card" id="summary"></div>
    <div class="actions"><button type="button" id="save" class="big">Save Sale</button></div>`.s;

  customerPicker($('#customer-box'), (c) => { customer = c; });

  // Show the picture of the item chosen in the list, so the right one is easy to pick.
  $('#pick-variant').addEventListener('change', () => {
    const v = variants.find((x) => x.id === Number($('#pick-variant').value));
    $('#pick-thumb').innerHTML = thumb(v ? v.product_id : 0, v ? v.image_version : null, 'md').s;
  });

  const saleType = () => $('input[name="type"]:checked').value;

  function renderLines() {
    const box = $('#lines');
    if (!lines.length) { box.innerHTML = '<p class="muted">No items added yet.</p>'; update(); return; }
    box.innerHTML = html`<table class="table">
      <thead><tr><th>Item</th><th>Qty</th><th>Price for one</th><th class="r">Amount</th><th></th></tr></thead>
      <tbody>${lines.map((l, i) => html`<tr>
        <td><div class="item-cell">${thumb(l.variant.product_id, l.variant.image_version, 'sm')}
          <div>${l.variant.product_name} - ${l.variant.variant_name}<div class="muted small-text">in stock: ${l.variant.stock}</div></div></div></td>
        <td><input type="number" class="qty" min="1" max="${l.variant.stock}" value="${l.qty}" data-i="${i}" data-f="qty"></td>
        <td><input type="text" class="money" inputmode="decimal" value="${moneyInput(l.price)}" data-i="${i}" data-f="price"></td>
        <td class="r" data-amount="${i}">${rs(l.qty * l.price)}</td>
        <td><button type="button" class="link danger" data-remove="${i}">Remove</button></td></tr>`)}</tbody></table>`.s;
    // Update the numbers while typing, without redrawing the box being typed in.
    $$('input[data-f]', box).forEach((inp) => {
      inp.oninput = () => {
        const i = Number(inp.dataset.i);
        const l = lines[i];
        try {
          if (inp.dataset.f === 'qty') l.qty = readWhole(inp.value, 'Quantity');
          else l.price = readMoney(inp.value, 'Price');
          delete l.error;
        } catch (err) { l.error = err.message; }
        $(`[data-amount="${i}"]`, box).textContent = rs(l.qty * l.price);
        update();
      };
    });
    $$('[data-remove]', box).forEach((b) => { b.onclick = () => { lines.splice(Number(b.dataset.remove), 1); renderLines(); }; });
    update();
  }

  // Works out the numbers. Returns null with a reason when something is missing.
  function calc() {
    if (!lines.length) return { problem: 'Add at least one item.' };
    const bad = lines.find((l) => l.error);
    if (bad) return { problem: `${bad.variant.variant_name}: ${bad.error}` };
    const cashTotal = lines.reduce((a, l) => a + l.qty * l.price, 0);
    const costTotal = lines.reduce((a, l) => a + l.qty * l.variant.supplier_cost, 0);
    for (const l of lines) {
      const sameItem = lines.filter((x) => x.variant.id === l.variant.id).reduce((a, x) => a + x.qty, 0);
      if (sameItem > l.variant.stock) return { problem: `Not enough stock for ${l.variant.variant_name}. Only ${l.variant.stock} left.` };
    }
    if (saleType() === 'cash') return { cashTotal, costTotal, profit: cashTotal - costTotal };
    let advance;
    let months;
    try {
      advance = readMoney($('#advance').value, 'Advance', { allowEmpty: true });
      months = readWhole($('#months').value, 'Months');
    } catch (err) { return { problem: err.message, cashTotal }; }
    try {
      const plan = createPlan({ cashPrice: cashTotal, advance, months, startDate: $('#sale-date').value || today() });
      return { cashTotal, costTotal, advance, plan, profit: advance + plan.totalToPay - costTotal };
    } catch (err) { return { problem: err.message, cashTotal }; }
  }

  function update() {
    const isInst = saleType() === 'installment';
    $('#inst-fields').hidden = !isInst;
    $('#cust-hint').textContent = isInst ? '(needed for installments)' : '(not needed for cash)';
    const c = calc();
    const box = $('#summary');
    if (c.problem) {
      box.innerHTML = html`<h2>Summary</h2>${c.cashTotal ? html`<p>Cash price: <strong>${rs(c.cashTotal)}</strong></p>` : ''}
        <div class="status warn">${c.problem}</div>`.s;
      return;
    }
    if (!isInst) {
      box.innerHTML = html`<h2>Summary</h2>
        <table class="sum"><tr><td>Customer pays now</td><td class="r big-num">${rs(c.cashTotal)}</td></tr>
        <tr class="muted"><td>Profit on this sale</td><td class="r">${rs(c.profit)}</td></tr></table>`.s;
      return;
    }
    const p = c.plan;
    box.innerHTML = html`<h2>Summary</h2>
      <table class="sum">
        <tr><td>Cash price</td><td class="r">${rs(c.cashTotal)}</td></tr>
        <tr><td>Advance paid now</td><td class="r">${rs(c.advance)}</td></tr>
        <tr><td>Remaining amount</td><td class="r">${rs(p.principal)}</td></tr>
        <tr><td>${RATE_PERCENT}% x ${p.months} month(s) added</td><td class="r">${rs(p.interest)}</td></tr>
        <tr class="strong"><td>Total to pay in installments</td><td class="r big-num">${rs(p.totalToPay)}</td></tr>
        <tr class="strong"><td>Every month</td><td class="r big-num">${rs(p.rows[0].due)}</td></tr>
        <tr class="muted"><td>Profit on this sale</td><td class="r">${rs(c.profit)}</td></tr>
      </table>
      <details><summary>See all ${p.months} month(s)</summary>
        <table class="table"><thead><tr><th>Month</th><th>Due date</th><th class="r">Amount</th></tr></thead>
        <tbody>${p.rows.map((r) => html`<tr><td>${r.no}</td><td>${niceDate(r.dueDate)}</td><td class="r">${rs(r.due)}</td></tr>`)}</tbody></table>
      </details>`.s;
  }

  $('#add-line').onclick = () => {
    const id = Number($('#pick-variant').value);
    if (!id) { toast('Choose an item first', 'error'); return; }
    const v = variants.find((x) => x.id === id);
    const existing = lines.find((l) => l.variant.id === id);
    if (existing) existing.qty += 1;
    else lines.push({ variant: v, qty: 1, price: v.cash_price });
    $('#pick-variant').value = '';
    $('#pick-variant').dispatchEvent(new Event('change')); // clears the big picture too
    renderLines();
  };
  $$('input[name="type"]').forEach((r) => { r.onchange = update; });
  ['#advance', '#months', '#sale-date'].forEach((s) => { $(s).oninput = update; $(s).onchange = update; });

  $('#save').onclick = (e) => act(e.target, async () => {
    const c = calc();
    if (c.problem) throw new ApiError(c.problem);
    const type = saleType();
    if (type === 'installment' && !customer) throw new ApiError('Choose or add the customer for an installment sale.');
    const body = {
      customerId: customer ? customer.id : null,
      date: readDate('#sale-date', 'Sale date'),
      saleType: type,
      lines: lines.map((l) => ({ variantId: l.variant.id, qty: l.qty, unitPrice: l.price })),
    };
    const what = type === 'cash'
      ? `Cash sale of ${rs(c.cashTotal)}.`
      : `Installment sale: advance ${rs(c.advance)}, then ${rs(c.plan.rows[0].due)} for ${c.plan.months} month(s). Total ${rs(c.plan.totalToPay)}.`;
    if (!confirm(`${what}\n\nSave this sale?`)) return;
    if (type === 'installment') { body.advance = c.advance; body.months = c.plan.months; }
    const { id } = await post('/api/sales', body);
    toast('Sale saved');
    go(`#/sale/${id}`);
  });

  renderLines();
}
