// New Sale: pick items, choose cash or installments, see the full calculation
// before saving. The preview uses the SAME rules file as the saving code
// (shared/engine.js), so what you see is exactly what gets saved.
import { createPlan, RATE_PERCENT, MAX_RATE_PERCENT, MAX_MONTHS } from '/shared/engine.js';
import {
  get, post, html, $, $$, rs, readMoney, moneyInput, readWhole, today, niceDate, act, toast, go, ApiError, thumb, readDate,
} from '../lib.js';
import { customerPicker } from './customer-picker.js';

// An unsaved sale is kept here (and in the browser's storage) so leaving the screen,
// or closing the app, does not lose it. It is cleared when the sale is saved or cleared.
const DRAFT_KEY = 'shop.draft.newSale';
function loadDraft() {
  try { return JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null'); } catch { return null; }
}

export async function render(el) {
  const { variants } = await get('/api/sellable');
  const lines = []; // { variant, qty, price } price in minor units
  let customer = null;
  const draft = loadDraft();
  // True once the admin types their own total; then the worked-out total no longer replaces it.
  let totalTyped = false;
  // The % the admin chose; the % box shows a different one while a typed total is in use.
  let baseRate = String(RATE_PERCENT);
  // True once the admin types their own cash price total.
  let cashTyped = false;

  el.innerHTML = html`
    <div class="title-row"><h1>New Sale</h1>
      <button type="button" id="clear-draft" class="secondary small" hidden>Clear and start again</button></div>
    <p id="draft-note" class="status" hidden>Your unsaved sale is still here. Save it, or press "Clear and start again".</p>
    ${variants.length ? '' : html`<div class="status warn">There are no products yet. First add products in
      <a href="#/products">Products</a> and their stock in <a href="#/purchase">Add Stock</a>.</div>`}
    <div class="card">
      <h2>1. Items</h2>
      <div class="row">
        <span id="pick-thumb">${thumb(0, null, 'md')}</span>
        <select id="pick-variant" class="grow">
          <option value="">Choose an item to add it to the sale...</option>
          ${variants.map((v) => html`<option value="${v.id}" ${v.stock <= 0 ? 'disabled' : ''}>
            ${v.category_name} / ${v.product_name} - ${v.variant_name} | ${rs(v.cash_price)} | stock ${v.stock}${v.stock <= 0 ? ' (none left)' : ''}</option>`)}
        </select>
      </div>
      <div id="lines"></div>
    </div>

    <div class="card">
      <h2>2. How will the customer pay?</h2>
      <div class="choice">
        <label class="radio"><input type="radio" name="type" value="cash" checked> Cash (full payment now)</label>
        <label class="radio"><input type="radio" name="type" value="installment"> Installments</label>
      </div>
      <div id="cash-fields">
        <div class="grid3">
          <label>Total price for this customer<input type="text" id="cash-total" inputmode="decimal"></label>
        </div>
        <p class="muted small-text" id="cash-hint">Added up from the items. You can type a different price for this customer.</p>
      </div>
      <div id="inst-fields" hidden>
        <div class="grid3">
          <label>Advance paid now (can be 0)<input type="text" id="advance" inputmode="decimal" value="0"></label>
          <label>Number of months (1 to ${MAX_MONTHS})<input type="number" id="months" min="1" max="${MAX_MONTHS}" value="6"></label>
          <label>Commission % per month<input type="text" id="rate" inputmode="decimal" value="${RATE_PERCENT}"></label>
        </div>
        <p class="muted">This % of the remaining amount is added for each month. You can change it for this sale.</p>
        <div class="grid3">
          <label>Total to pay in installments<input type="text" id="total" inputmode="decimal"></label>
        </div>
        <p class="muted small-text" id="total-hint">Worked out from the % above. You can type a different total, for example a round number. The % then changes to match it.</p>
      </div>
      <label>Sale date<input type="date" id="sale-date" value="${today()}"></label>
    </div>

    <div class="card">
      <h2>3. Customer <span id="cust-hint" class="muted small-text">(not needed for cash)</span></h2>
      <div id="customer-box"></div>
    </div>

    <div class="card" id="summary"></div>
    <div class="actions"><button type="button" id="save" class="big">Save Sale</button></div>`.s;

  // Put back an unsaved sale, if there is one.
  if (draft && draft.lines && draft.lines.length) {
    for (const d of draft.lines) {
      const v = variants.find((x) => x.id === d.variantId);
      if (v) lines.push({ variant: v, qty: d.qty, price: d.price });
    }
    customer = draft.customer || null;
    totalTyped = !!draft.totalTyped;
    cashTyped = !!draft.cashTyped;
    baseRate = draft.baseRate || baseRate;
    $(`input[name="type"][value="${draft.type === 'installment' ? 'installment' : 'cash'}"]`).checked = true;
    for (const [id, v] of Object.entries(draft.fields || {})) if ($(id) && v !== undefined) $(id).value = v;
    $('#rate').value = baseRate;
    if (lines.length) { $('#draft-note').hidden = false; $('#clear-draft').hidden = false; }
  }

  function saveDraft() {
    if (!lines.length) { localStorage.removeItem(DRAFT_KEY); $('#clear-draft').hidden = true; return; }
    $('#clear-draft').hidden = false;
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      lines: lines.map((l) => ({ variantId: l.variant.id, qty: l.qty, price: l.price })),
      customer, totalTyped, cashTyped, baseRate, type: saleType(),
      fields: Object.fromEntries(['#advance', '#months', '#total', '#cash-total'].map((id) => [id, $(id).value])),
    }));
  }

  customerPicker($('#customer-box'), (c) => { customer = c; saveDraft(); }, customer);


  const saleType = () => $('input[name="type"]:checked').value;

  // Shows a red note under a price box at once when it is below the supplier price.
  function markLow(i) {
    const l = lines[i];
    const note = $(`[data-low="${i}"]`);
    const inp = $(`input[data-f="price"][data-i="${i}"]`);
    if (!note || !inp) return;
    const low = !l.error && l.price < l.variant.supplier_cost;
    note.textContent = low ? `Less than supplier price (${rs(l.variant.supplier_cost)}). Cannot be saved.` : '';
    inp.classList.toggle('bad-input', low);
  }

  function renderLines() {
    const box = $('#lines');
    if (!lines.length) { box.innerHTML = '<p class="muted">No items added yet.</p>'; update(); return; }
    box.innerHTML = html`<table class="table">
      <thead><tr><th>Item</th><th>Qty</th><th class="r">Supplier price</th><th>Price for one</th><th class="r">Amount</th><th></th></tr></thead>
      <tbody>${lines.map((l, i) => html`<tr>
        <td><div class="item-cell">${thumb(l.variant.product_id, l.variant.image_version, 'sm')}
          <div>${l.variant.product_name} - ${l.variant.variant_name}<div class="muted small-text">in stock: ${l.variant.stock}</div></div></div></td>
        <td><input type="number" class="qty" min="1" max="${l.variant.stock}" value="${l.qty}" data-i="${i}" data-f="qty"></td>
        <td class="r muted">${rs(l.variant.supplier_cost)}</td>
        <td><input type="text" class="money" inputmode="decimal" value="${moneyInput(l.price)}" data-i="${i}" data-f="price">
          <div class="bad-text small-text" data-low="${i}"></div></td>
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
        cashTyped = false;
        $(`[data-amount="${i}"]`, box).textContent = rs(l.qty * l.price);
        markLow(i);
        update();
      };
    });
    lines.forEach((_, i) => markLow(i));
    $$('[data-remove]', box).forEach((b) => { b.onclick = () => { lines.splice(Number(b.dataset.remove), 1); cashTyped = false; renderLines(); }; });
    update();
  }

  // Works out the numbers. Returns null with a reason when something is missing.
  function calc() {
    if (!lines.length) return { problem: 'Add at least one item.' };
    const bad = lines.find((l) => l.error);
    if (bad) return { problem: `${bad.variant.variant_name}: ${bad.error}` };
    const itemsTotal = lines.reduce((a, l) => a + l.qty * l.price, 0);
    const costTotal = lines.reduce((a, l) => a + l.qty * l.variant.supplier_cost, 0);
    for (const l of lines) {
      const sameItem = lines.filter((x) => x.variant.id === l.variant.id).reduce((a, x) => a + x.qty, 0);
      if (sameItem > l.variant.stock) return { problem: `Not enough stock for ${l.variant.variant_name}. Only ${l.variant.stock} left.` };
    }
    const belowCost = (price) => price < costTotal
      ? `Price cannot be less than the supplier price (${rs(costTotal)}).` : null;
    if (saleType() === 'cash') {
      let cashTotal = itemsTotal;
      if (cashTyped) {
        try { cashTotal = readMoney($('#cash-total').value, 'Total price'); } catch (err) { return { problem: err.message, itemsTotal }; }
        if (cashTotal <= 0) return { problem: 'Total price must be more than zero.', itemsTotal };
      }
      const low = belowCost(cashTotal);
      if (low) return { problem: low, cashTotal, itemsTotal };
      return { cashTotal, itemsTotal, costTotal, profit: cashTotal - costTotal };
    }
    const cashTotal = itemsTotal;
    const low = belowCost(cashTotal);
    if (low) return { problem: low, cashTotal };
    let advance;
    let months;
    let ratePercent;
    try {
      advance = readMoney($('#advance').value, 'Advance', { allowEmpty: true });
      months = readWhole($('#months').value, 'Months');
      const rateText = baseRate.trim();
      if (rateText === '' || !/^\d+(\.\d{1,2})?$/.test(rateText)) throw new Error(`Commission %: type a number from 0 to ${MAX_RATE_PERCENT}, like 4 or 3.5`);
      ratePercent = Number(rateText);
    } catch (err) { return { problem: err.message, cashTotal }; }
    try {
      const base = { cashPrice: cashTotal, advance, months, startDate: $('#sale-date').value || today(), ratePercent };
      const worked = createPlan(base);
      let plan = worked;
      if (totalTyped) {
        let typed;
        try {
          typed = readMoney($('#total').value, 'Total to pay');
          plan = createPlan({ ...base, totalToPay: typed });
        } catch (err) { return { problem: err.message, cashTotal, worked }; }
      }
      return { cashTotal, costTotal, advance, plan, worked, ratePercent: plan.rateBp / 100, profit: advance + plan.totalToPay - costTotal };
    } catch (err) { return { problem: err.message, cashTotal }; }
  }

  function update() {
    const isInst = saleType() === 'installment';
    $('#inst-fields').hidden = !isInst;
    $('#cust-hint').textContent = isInst ? '(needed for installments)' : '(not needed for cash)';
    saveDraft();
    const c = calc();
    const box = $('#summary');
    $('#cash-fields').hidden = isInst;
    // Keep the total boxes showing the worked-out numbers until the admin types their own.
    if (!isInst && !cashTyped) $('#cash-total').value = c.itemsTotal ? moneyInput(c.itemsTotal) : '';
    if (!isInst) {
      $('#cash-hint').innerHTML = cashTyped && c.itemsTotal
        ? html`Typed by you. Items add up to ${rs(c.itemsTotal)}. <button type="button" class="link" id="cash-reset">Use items total</button>`.s
        : 'Added up from the items. You can type a different price for this customer.';
      const reset = $('#cash-reset');
      if (reset) reset.onclick = () => { cashTyped = false; update(); };
      // Too low a price: say so under the box at once, not only when Save is pressed.
      const low = cashTyped && c.cashTotal !== undefined && c.costTotal === undefined && /supplier price/.test(c.problem || '');
      if (low) $('#cash-hint').innerHTML += html` <br><span class="bad-text">${c.problem} Cannot be saved.</span>`.s;
      $('#cash-total').classList.toggle('bad-input', !!low);
    }
    if (isInst && !totalTyped) $('#total').value = c.plan ? moneyInput(c.plan.totalToPay) : '';
    if (isInst) {
      // The % box follows a typed total; it goes back to the chosen % otherwise.
      if (document.activeElement !== $('#rate')) $('#rate').value = totalTyped && c.plan ? String(c.ratePercent) : baseRate;
      $('#total-hint').innerHTML = totalTyped && c.worked
        ? html`Typed by you. This makes the commission <strong>${c.plan ? `${c.ratePercent}%` : '...'}</strong> per month
          (worked-out total at ${baseRate}% was ${rs(c.worked.totalToPay)}).
          <button type="button" class="link" id="total-reset">Use ${baseRate}% again</button>`.s
        : 'Worked out from the % above. You can type a different total, for example a round number. The % then changes to match it.';
      const reset = $('#total-reset');
      if (reset) reset.onclick = () => { totalTyped = false; update(); };
    }
    if (c.problem) {
      box.innerHTML = html`<h2>Summary</h2>${c.cashTotal ? html`<p>Cash price: <strong>${rs(c.cashTotal)}</strong></p>` : ''}
        <div class="status warn">${c.problem}</div>`.s;
      return;
    }
    if (!isInst) {
      box.innerHTML = html`<h2>Summary</h2>
        <table class="sum"><tr><td>Customer pays now</td><td class="r big-num">${rs(c.cashTotal)}</td></tr>
        ${c.cashTotal !== c.itemsTotal ? html`<tr class="muted"><td>Changed by you from ${rs(c.itemsTotal)}</td>
          <td class="r">${c.cashTotal > c.itemsTotal ? '+ ' : '- '}${rs(Math.abs(c.cashTotal - c.itemsTotal))}</td></tr>` : ''}
        <tr class="muted"><td>Profit on this sale</td><td class="r">${rs(c.profit)}</td></tr></table>`.s;
      return;
    }
    const p = c.plan;
    box.innerHTML = html`<h2>Summary</h2>
      <table class="sum">
        <tr><td>Cash price</td><td class="r">${rs(c.cashTotal)}</td></tr>
        <tr><td>Advance paid now</td><td class="r">${rs(c.advance)}</td></tr>
        <tr><td>Remaining amount</td><td class="r">${rs(p.principal)}</td></tr>
        <tr><td>${c.ratePercent}% x ${p.months} month(s) added</td><td class="r">${rs(p.interest - p.adjustment)}</td></tr>
        ${p.adjustment ? html`<tr class="muted"><td>Rounding, to match the total you typed</td><td class="r">${p.adjustment > 0 ? '+ ' : '- '}${rs(Math.abs(p.adjustment))}</td></tr>` : ''}
        <tr class="strong"><td>Total to pay in installments</td><td class="r big-num">${rs(p.totalToPay)}</td></tr>
        <tr class="strong"><td>Every month</td><td class="r big-num">${rs(p.rows[0].due)}</td></tr>
        <tr class="muted"><td>Profit on this sale</td><td class="r">${rs(c.profit)}</td></tr>
      </table>
      <details><summary>See all ${p.months} month(s)</summary>
        <table class="table"><thead><tr><th>Month</th><th>Due date</th><th class="r">Amount</th></tr></thead>
        <tbody>${p.rows.map((r) => html`<tr><td>${r.no}</td><td>${niceDate(r.dueDate)}</td><td class="r">${rs(r.due)}</td></tr>`)}</tbody></table>
      </details>`.s;
  }

  // Choosing an item in the list adds it to the sale straight away (no extra button).
  $('#pick-variant').onchange = () => {
    const id = Number($('#pick-variant').value);
    const v = variants.find((x) => x.id === id);
    if (!v) return;
    $('#pick-thumb').innerHTML = thumb(v.product_id, v.image_version, 'md').s;
    const existing = lines.find((l) => l.variant.id === id);
    if (existing) existing.qty += 1;
    else lines.push({ variant: v, qty: 1, price: v.cash_price });
    cashTyped = false;
    $('#pick-variant').value = '';
    toast(`${v.product_name} - ${v.variant_name} added`);
    renderLines();
  };
  $$('input[name="type"]').forEach((r) => { r.onchange = update; });
  ['#advance', '#months', '#sale-date'].forEach((s) => { $(s).oninput = update; $(s).onchange = update; });
  // A new % or months or advance means a new worked-out total, so a typed total is dropped.
  ['#advance', '#months'].forEach((s) => { $(s).addEventListener('input', () => { totalTyped = false; update(); }); });
  $('#rate').oninput = () => { baseRate = $('#rate').value; totalTyped = false; update(); };
  $('#total').oninput = () => { totalTyped = true; update(); };
  $('#cash-total').oninput = () => { cashTyped = true; update(); };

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
      ? `Cash sale of ${rs(c.cashTotal)}.${c.cashTotal !== c.itemsTotal ? ` (changed by you from ${rs(c.itemsTotal)})` : ''}`
      : `Installment sale: advance ${rs(c.advance)}, then ${rs(c.plan.rows[0].due)} for ${c.plan.months} month(s).\n` +
        `Commission ${c.ratePercent}% per month. Total ${rs(c.plan.totalToPay)}${totalTyped ? ` (typed by you)` : ''}.`;
    if (!confirm(`${what}\n\nSave this sale?`)) return;
    if (type === 'installment') {
      body.advance = c.advance;
      body.months = c.plan.months;
      body.ratePercent = Number(baseRate);
      if (totalTyped) body.totalToPay = c.plan.totalToPay;
    } else if (c.cashTotal !== c.itemsTotal) {
      body.totalPrice = c.cashTotal;
    }
    const { id } = await post('/api/sales', body);
    localStorage.removeItem(DRAFT_KEY);
    toast('Sale saved');
    go(`#/sale/${id}`);
  });

  $('#clear-draft').onclick = () => {
    if (!confirm('Clear this unsaved sale and start again?')) return;
    localStorage.removeItem(DRAFT_KEY);
    render(el);
  };

  renderLines();
}
