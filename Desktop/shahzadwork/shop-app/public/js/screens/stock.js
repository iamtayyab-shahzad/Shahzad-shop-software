// Add Stock (buying from a supplier, cash or credit) and Suppliers (how much the shop owes).
import {
  get, post, put, del, html, $, $$, rs, readMoney, moneyInput, readWhole, today, niceDate, act, toast, val, go, ApiError,
  thumb, readDate, backLink,
} from '../lib.js';

// Everything that can be picked in Add Stock: each variety that can be sold, and each
// product that has no price yet (picking it asks for its price first).
function pickEntries(categories) {
  const out = [];
  for (const c of categories) {
    for (const p of c.products) {
      if (!p.active) continue;
      const vs = p.variants.filter((v) => v.active);
      for (const v of vs) {
        out.push({
          kind: 'variant',
          words: `${c.name} ${p.name} ${v.name}`.toLowerCase(),
          v: {
            id: v.id, variant_name: v.name, product_name: p.name, category_name: c.name, product_id: p.id,
            image_version: p.image_version, supplier_cost: v.supplier_cost, cash_price: v.cash_price, stock: v.stock, unit: v.unit,
          },
        });
      }
      if (!vs.length) out.push({ kind: 'noprice', words: `${c.name} ${p.name}`.toLowerCase(), c, p });
    }
  }
  return out;
}

// Unsaved Add Stock is kept so leaving the screen does not lose it. Cleared when saved.
const STOCK_DRAFT = 'shop.draft.addStock';

export async function renderPurchase(el) {
  const [{ categories: cats }, { suppliers }] = await Promise.all([get('/api/catalog'), get('/api/suppliers')]);
  let categories = cats;
  let entries = pickEntries(categories);
  const lines = []; // { variant, qty, cost }

  el.innerHTML = html`
    <div class="title-row"><h1>Add Stock</h1>
      <button type="button" id="clear-draft" class="secondary small" hidden>Clear and start again</button></div>
    <p id="draft-note" class="status" hidden>Your unsaved stock is still here. Save it, or press "Clear and start again".</p>
    <div class="card">
      <div class="grid3">
        <label>Supplier *
          <select id="supplier"><option value="">Choose supplier...</option>
            ${suppliers.map((s) => html`<option value="${s.id}">${s.name} (${s.phone || ''})</option>`)}</select></label>
        <label>Date<input type="date" id="date" value="${today()}"></label>
      </div>
      <p class="muted">New supplier? Add them in <a href="#/suppliers">Suppliers</a> first.</p>
    </div>
    <div class="card">
      <h2>Items bought</h2>
      <div class="row">
        <input type="search" id="find" class="grow" placeholder="Type to find an item, for example: fan, geyser, Sohrab">
        <button type="button" class="secondary" id="new-item">+ New product</button>
      </div>
      <p class="muted small-text">Click an item to add it. Items marked "no price yet" ask for their price first.</p>
      <div id="pick-list" class="pick-list"></div>
      <div id="new-box" class="subcard" hidden></div>
      <h3>Added to this stock</h3>
      <div id="lines"></div>
    </div>
    <div class="card" id="pay-box"></div>
    <div class="actions"><button type="button" id="save" class="big">Save Stock</button></div>`.s;

  const total = () => lines.reduce((a, l) => a + l.qty * l.cost, 0);
  // Until the owner types an amount in "Paid now", it follows the total (paid in full).
  // Once they type one, it is never changed behind their back.
  let paidTyped = false;
  let lineError = '';

  // Put back unsaved stock, if there is one.
  let draft = null;
  try { draft = JSON.parse(localStorage.getItem(STOCK_DRAFT) || 'null'); } catch { draft = null; }
  let draftPaid = null;
  if (draft && draft.lines && draft.lines.length) {
    for (const d of draft.lines) {
      const e = entries.find((x) => x.kind === 'variant' && x.v.id === d.variantId);
      if (e) lines.push({ variant: e.v, qty: d.qty, cost: d.cost });
    }
    if (draft.supplierId && suppliers.some((x) => x.id === draft.supplierId)) $('#supplier').value = String(draft.supplierId);
    paidTyped = !!draft.paidTyped;
    draftPaid = draft.paid;
    if (lines.length) { $('#draft-note').hidden = false; $('#clear-draft').hidden = false; }
  }
  function saveDraft() {
    if (!lines.length) { localStorage.removeItem(STOCK_DRAFT); $('#clear-draft').hidden = true; return; }
    $('#clear-draft').hidden = false;
    localStorage.setItem(STOCK_DRAFT, JSON.stringify({
      lines: lines.map((l) => ({ variantId: l.variant.id, qty: l.qty, cost: l.cost })),
      supplierId: Number($('#supplier').value) || null,
      paidTyped, paid: $('#paid') ? $('#paid').value : null,
    }));
  }

  function updatePay() {
    $('#total').textContent = rs(total());
    const paidBox = $('#paid');
    if (!paidBox) { saveDraft(); return; }
    if (paidTyped && draftPaid !== null) { paidBox.value = draftPaid; draftPaid = null; }
    if (!paidTyped) paidBox.value = moneyInput(total());
    try {
      const paid = readMoney(paidBox.value, 'Paid now', { allowEmpty: true });
      $('#credit-note').textContent = paid > total() ? 'Paid now is more than the total.'
        : paid < total() ? `Added to what the shop owes this supplier: ${rs(total() - paid)}` : 'Paid in full.';
    } catch (err) { $('#credit-note').textContent = err.message; }
    saveDraft();
  }

  function renderPay() {
    const hasSupplier = !!$('#supplier').value;
    const keep = $('#paid') ? $('#paid').value : moneyInput(total());
    $('#pay-box').innerHTML = html`<h2>Payment</h2>
      <p>Total: <strong class="big-num" id="total"></strong></p>
      ${hasSupplier ? html`<label>Paid to supplier now (the rest is kept as credit)
        <input type="text" id="paid" inputmode="decimal" value="${keep}"></label>
        <p class="muted" id="credit-note"></p>`
        : html`<p class="muted">Choose the supplier first.</p>`}`.s;
    if ($('#paid')) $('#paid').oninput = () => { paidTyped = true; updatePay(); };
    updatePay();
  }

  function renderLines() {
    const box = $('#lines');
    box.innerHTML = lines.length ? html`<table class="table">
      <thead><tr><th>Item</th><th>Qty</th><th>Supplier price for one</th><th class="r">Amount</th><th></th></tr></thead>
      <tbody>${lines.map((l, i) => html`<tr><td><span class="item-cell">${thumb(l.variant.product_id, l.variant.image_version)}
          ${l.variant.product_name} - ${l.variant.variant_name}</span></td>
        <td><input type="number" class="qty" min="1" value="${l.qty}" data-i="${i}" data-f="qty"></td>
        <td><input type="text" class="money" inputmode="decimal" value="${moneyInput(l.cost)}" data-i="${i}" data-f="cost"></td>
        <td class="r" data-amount="${i}">${rs(l.qty * l.cost)}</td>
        <td><button type="button" class="link danger" data-remove="${i}">Remove</button></td></tr>`)}</tbody></table>`.s
      : '<p class="muted">No items added yet.</p>';
    // Update amounts while typing, without redrawing the box being typed in.
    $$('input[data-f]', box).forEach((inp) => {
      inp.oninput = () => {
        const i = Number(inp.dataset.i);
        const l = lines[i];
        try {
          if (inp.dataset.f === 'qty') l.qty = readWhole(inp.value, 'Quantity');
          else l.cost = readMoney(inp.value, 'Supplier price', { allowEmpty: true });
          lineError = '';
        } catch (err) { lineError = err.message; }
        $(`[data-amount="${i}"]`, box).textContent = rs(l.qty * l.cost);
        updatePay();
      };
    });
    $$('[data-remove]', box).forEach((b) => { b.onclick = () => { lines.splice(Number(b.dataset.remove), 1); renderLines(); }; });
    updatePay();
  }

  function addLine(v) {
    const existing = lines.find((l) => l.variant.id === v.id);
    if (existing) existing.qty += 1; else lines.push({ variant: v, qty: 1, cost: v.supplier_cost });
    renderLines();
    toast(`Added: ${v.product_name} - ${v.variant_name}`);
  }

  function renderPick() {
    const words = $('#find').value.toLowerCase().split(/\s+/).filter(Boolean);
    const found = entries.filter((e) => words.every((w) => e.words.includes(w)));
    const shown = found.slice(0, 60);
    $('#pick-list').innerHTML = !entries.length
      ? html`<p class="muted">No products yet. Press "+ New product" to add one.</p>`.s
      : !found.length ? html`<p class="muted">Nothing found. Press "+ New product" to add it.</p>`.s
        : html`${shown.map((e, i) => (e.kind === 'variant'
          ? html`<button type="button" class="pick" data-pick="${i}">
              ${thumb(e.v.product_id, e.v.image_version)}
              <span class="pick-text"><strong>${e.v.product_name}</strong> - ${e.v.variant_name}
                <span class="muted small-text">${e.v.category_name} · In stock: ${e.v.stock} · Supplier price ${rs(e.v.supplier_cost)}</span></span>
              <span class="pick-add">+ Add</span></button>`
          : html`<button type="button" class="pick noprice" data-pick="${i}">
              ${thumb(e.p.id, e.p.image_version)}
              <span class="pick-text"><strong>${e.p.name}</strong>
                <span class="muted small-text">${e.c.name} · no price yet</span></span>
              <span class="pick-add">Set price</span></button>`))}
          ${found.length > shown.length ? html`<p class="muted small-text">Showing ${shown.length} of ${found.length}. Type more to find faster.</p>` : ''}`.s;
    $$('[data-pick]').forEach((b) => {
      b.onclick = () => {
        const e = shown[Number(b.dataset.pick)];
        if (e.kind === 'variant') addLine(e.v);
        else openNew({ categoryId: e.c.id, productId: e.p.id });
      };
    });
  }

  // Form to add a new product (or the price of one that has none) right here.
  function openNew({ categoryId = '', productId = '' } = {}) {
    const box = $('#new-box');
    box.hidden = false;
    box.innerHTML = html`<div class="title-row"><h3>New product</h3>
        <button type="button" class="link" id="nb-close">Close</button></div>
      <div class="grid3">
        <label>Category *<select id="nb-cat"><option value="">Choose...</option>
          ${categories.map((c) => html`<option value="${c.id}">${c.name}</option>`)}
          <option value="new">+ New category</option></select></label>
        <label id="nb-cat-new-l" hidden>New category name *<input type="text" id="nb-cat-new" placeholder="e.g. Solar"></label>
        <label>Product *<select id="nb-prod"></select></label>
        <label id="nb-prod-new-l" hidden>New product name *<input type="text" id="nb-prod-new" placeholder="e.g. Sohrab Fan AC/DC"></label>
      </div>
      <div class="grid4">
        <label>Type / variety *<input type="text" id="nb-var" value="Standard" placeholder="e.g. 56 inch, AC DC"></label>
        <label>Unit<input type="text" id="nb-unit" value="piece"></label>
        <label>Supplier price (cost) *<input type="text" id="nb-cost" inputmode="decimal"></label>
        <label>Cash sale price *<input type="text" id="nb-price" inputmode="decimal"></label>
      </div>
      <button type="button" id="nb-save">Save product and add to this stock</button>`.s;

    const fillProducts = (selected = '') => {
      const c = categories.find((x) => x.id === Number($('#nb-cat').value));
      const prods = c ? c.products.filter((p) => p.active) : [];
      $('#nb-prod').innerHTML = html`<option value="new">+ New product</option>
        ${prods.map((p) => html`<option value="${p.id}">${p.name}${p.variants.length ? '' : ' (no price yet)'}</option>`)}`.s;
      $('#nb-prod').value = selected && prods.some((p) => p.id === Number(selected)) ? String(selected) : 'new';
      $('#nb-cat-new-l').hidden = $('#nb-cat').value !== 'new';
      $('#nb-prod-new-l').hidden = $('#nb-prod').value !== 'new';
    };
    $('#nb-cat').value = String(categoryId);
    fillProducts(productId);
    $('#nb-cat').onchange = () => fillProducts();
    $('#nb-prod').onchange = () => { $('#nb-prod-new-l').hidden = $('#nb-prod').value !== 'new'; };
    $('#nb-close').onclick = () => { box.hidden = true; box.innerHTML = ''; };
    $('#nb-save').onclick = (e) => act(e.target, async () => {
      // Check everything first, so nothing is half-saved.
      const catChoice = $('#nb-cat').value;
      if (!catChoice) throw new ApiError('Choose a category.');
      const newCat = val('#nb-cat-new').trim();
      if (catChoice === 'new' && !newCat) throw new ApiError('Type the new category name.');
      const prodChoice = $('#nb-prod').value;
      const newProd = val('#nb-prod-new').trim();
      if (prodChoice === 'new' && !newProd) throw new ApiError('Type the new product name.');
      const variety = {
        name: val('#nb-var').trim(),
        unit: val('#nb-unit').trim() || 'piece',
        supplierCost: readMoney(val('#nb-cost'), 'Supplier price'),
        cashPrice: readMoney(val('#nb-price'), 'Cash sale price'),
      };
      if (!variety.name) throw new ApiError('Type the variety, or leave it as "Standard".');
      if (variety.cashPrice <= 0) throw new ApiError('Cash sale price must be more than 0.');

      let categoryIdNow = Number(catChoice);
      if (catChoice === 'new') categoryIdNow = (await post('/api/categories', { name: newCat })).id;
      let productIdNow = Number(prodChoice);
      if (prodChoice === 'new') productIdNow = (await post('/api/products', { categoryId: categoryIdNow, name: newProd })).id;
      const { id: variantId } = await post('/api/variants', { productId: productIdNow, ...variety });

      categories = (await get('/api/catalog')).categories;
      entries = pickEntries(categories);
      const added = entries.find((x) => x.kind === 'variant' && x.v.id === variantId);
      box.hidden = true;
      box.innerHTML = '';
      renderPick();
      if (added) addLine(added.v);
      toast('Product saved and added to this stock');
    });
    box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  $('#find').oninput = renderPick;
  $('#new-item').onclick = () => openNew();
  $('#supplier').onchange = renderPay;

  $('#save').onclick = (e) => act(e.target, async () => {
    if (!lines.length) throw new ApiError('Add at least one item.');
    if (lineError) throw new ApiError(lineError);
    const supplierId = Number($('#supplier').value) || null;
    if (!supplierId) throw new ApiError('Choose the supplier you bought this stock from.');
    const paidNow = readMoney($('#paid').value, 'Paid now', { allowEmpty: true });
    if (paidNow > total()) throw new ApiError('Paid now cannot be more than the total.');
    const body = {
      supplierId, date: readDate('#date'), paidNow,
      lines: lines.map((l) => ({ variantId: l.variant.id, qty: l.qty, unitCost: l.cost })),
    };
    await post('/api/purchases', body);
    localStorage.removeItem(STOCK_DRAFT);
    toast(`Stock saved. ${lines.reduce((a, l) => a + l.qty, 0)} item(s) added.`);
    go('#/products');
  });

  $('#clear-draft').onclick = () => {
    if (!confirm('Clear this unsaved stock and start again?')) return;
    localStorage.removeItem(STOCK_DRAFT);
    renderPurchase(el);
  };

  renderPick();
  renderPay();
  renderLines();
}

export async function renderSuppliers(el) {
  const { suppliers } = await get('/api/suppliers');
  const owedAll = suppliers.reduce((a, s) => a + s.owed, 0);
  el.innerHTML = html`
    <h1>Suppliers</h1>
    <div class="nums"><div class="num"><div class="num-label">Shop owes all suppliers</div><div class="num-value">${rs(owedAll)}</div></div></div>
    <div class="card"><h2>Add supplier</h2>
      <div class="grid3"><label>Name *<input type="text" id="name"></label>
        <label>Phone number *<input type="text" id="phone" inputmode="tel" placeholder="e.g. 0300-1234567"></label></div>
      <p class="muted small-text">Two suppliers can have the same name, but not the same phone number.</p>
      <button type="button" id="save">Add supplier</button></div>
    <div class="card">${suppliers.length ? html`<table class="table">
      <thead><tr><th>Name</th><th>Phone</th><th class="r">Shop owes</th><th></th></tr></thead>
      <tbody>${suppliers.map((s) => html`<tr><td>${s.name}</td><td>${s.phone || ''}</td>
        <td class="r ${s.owed > 0 ? 'bad-text' : ''}">${rs(s.owed)}</td><td><a class="btn small" href="#/supplier/${s.id}">Open</a></td></tr>`)}
      </tbody></table>` : html`<p class="muted">No suppliers yet.</p>`}</div>`.s;
  $('#save').onclick = (e) => act(e.target, async () => {
    await post('/api/suppliers', { name: val('#name'), phone: val('#phone') });
    toast('Supplier added');
    await renderSuppliers(el);
  });
}

export async function renderSupplier(el, id) {
  const s = await get(`/api/suppliers/${id}`);
  el.innerHTML = html`
    ${backLink('#/suppliers', 'Back')}
    <h1>${s.name}</h1>
    <div class="nums"><div class="num ${s.owed > 0 ? 'bad' : 'good'}"><div class="num-label">Shop owes this supplier</div>
      <div class="num-value">${rs(s.owed)}</div></div></div>
    ${s.owed > 0 ? html`<div class="card"><h2>Pay supplier</h2>
      <div class="grid3"><label>Amount paid<input type="text" id="amount" inputmode="decimal" placeholder="Up to ${moneyInput(s.owed)}"></label>
        <label>Date<input type="date" id="date" value="${today()}"></label><label>Note<input type="text" id="note"></label></div>
      <button type="button" id="pay">Save payment</button></div>` : ''}
    ${returnCard(s)}
    <div class="card"><h2>Edit supplier</h2>
      <div class="grid3"><label>Name *<input type="text" id="name" value="${s.name}"></label>
        <label>Phone number *<input type="text" id="phone" inputmode="tel" value="${s.phone || ''}"></label></div>
      <div class="row">
        <button type="button" id="save">Save changes</button>
        <button type="button" class="link danger" id="delete">Delete supplier</button>
      </div>
      ${s.owed > 0 ? html`<p class="muted small-text">This supplier can be deleted only after the shop has paid all it owes (${rs(s.owed)}).</p>` : ''}
    </div>
    <div class="grid2">
      <div class="card"><h2>Stock bought</h2>${s.purchases.length ? html`<table class="table">
        <thead><tr><th>Date</th><th>Items</th><th class="r">Total</th><th class="r">Paid then</th></tr></thead>
        <tbody>${s.purchases.map((p) => html`<tr><td>${niceDate(p.purchase_date)}</td><td>${p.items || ""}</td><td class="r">${rs(p.total)}</td>
          <td class="r">${rs(p.paid_now)}</td></tr>`)}</tbody></table>` : html`<p class="muted">Nothing yet.</p>`}</div>
      <div class="card"><h2>Payments made</h2>${s.payments.length ? html`<table class="table">
        <thead><tr><th>Date</th><th>Note</th><th class="r">Amount</th></tr></thead>
        <tbody>${s.payments.map((p) => html`<tr><td>${niceDate(p.pay_date)}</td><td>${p.note || ''}</td>
          <td class="r ${p.amount < 0 ? 'good-text' : ''}">${p.amount < 0 ? `Money back ${rs(-p.amount)}` : rs(p.amount)}</td></tr>`)}</tbody></table>` : html`<p class="muted">Nothing yet.</p>`}</div>
    </div>
    ${s.returns.length ? html`<div class="card"><h2>Goods sent back</h2><table class="table">
      <thead><tr><th>Date</th><th>Item</th><th class="r">How many</th><th class="r">Taken off bill</th><th>Note</th><th></th></tr></thead>
      <tbody>${s.returns.map((r) => html`<tr><td>${niceDate(r.return_date)}</td><td>${r.label}</td><td class="r">${r.qty}</td>
        <td class="r">${rs(r.amount)}</td><td>${r.note || ''}</td>
        <td><button type="button" class="link danger" data-undo="${r.id}">Undo</button></td></tr>`)}</tbody></table></div>` : ''}`.s;
  bindReturn(el, s, id);
  if ($('#pay')) {
    $('#pay').onclick = (e) => act(e.target, async () => {
      const amount = readMoney($('#amount').value, 'Amount paid');
      if (!confirm(`Pay ${s.name} ${rs(amount)}?`)) return;
      await post(`/api/suppliers/${id}/pay`, { amount, date: readDate('#date'), note: $('#note').value });
      toast('Payment saved');
      await renderSupplier(el, id);
    });
  }
  $('#save').onclick = (e) => act(e.target, async () => {
    await put(`/api/suppliers/${id}`, { name: val('#name'), phone: val('#phone') });
    toast('Saved');
    await renderSupplier(el, id);
  });
  $('#delete').onclick = (e) => act(e.target, async () => {
    if (s.owed > 0) throw new ApiError(`Cannot delete ${s.name}: the shop still has to pay ${rs(s.owed)}. Pay it first, then delete.`);
    if (!confirm(`Delete supplier ${s.name}?\nOld stock records stay in the reports.`)) return;
    await del(`/api/suppliers/${id}`);
    toast('Supplier deleted');
    go('#/suppliers');
  });
}

// ----- Send goods back to this supplier -----
function returnCard(s) {
  s.returnable = s.returnable || [];
  s.returns = s.returns || [];
  const items = s.returnable.filter((r) => r.canReturn > 0);
  if (!s.returnable.length) return '';
  return html`<div class="card"><h2>Send goods back to ${s.name}</h2>
    ${items.length ? html`<p class="muted">Only goods bought from this supplier that are in the shop now.
        The supplier takes their price off what the shop owes.</p>
      <div class="grid3">
        <label>Item<select id="rt-item">${items.map((r) => html`<option value="${r.variantId}">${r.label} (can send ${r.canReturn})</option>`)}</select></label>
        <label>How many<input type="number" id="rt-qty" min="1" value="1"></label>
        <label>Date<input type="date" id="rt-date" value="${today()}"></label>
      </div>
      <label>Note (optional)<input type="text" id="rt-note" placeholder="e.g. damaged piece"></label>
      <div id="rt-preview"></div>
      <button type="button" id="rt-btn">Send back</button>`
    : html`<p class="muted">Nothing to send back: goods bought from this supplier are sold or already sent back.</p>`}
  </div>`;
}

function bindReturn(el, s, id) {
  $$('[data-undo]').forEach((b) => {
    b.onclick = (e) => act(e.target, async () => {
      if (!confirm('Undo this return?\nThe goods come back into the shop and the bill goes back up.')) return;
      await del(`/api/supplier-returns/${b.dataset.undo}`);
      toast('Return undone');
      await renderSupplier(el, id);
    });
  });
  if (!$('#rt-btn')) return;
  const pick = () => s.returnable.find((r) => r.variantId === Number($('#rt-item').value));
  const read = () => {
    const r = pick();
    const qty = readWhole($('#rt-qty').value, 'How many', { min: 1 });
    if (qty > r.canReturn) throw new ApiError(`You can send back at most ${r.canReturn} of ${r.label}`);
    const amount = qty === r.left ? r.costLeft : Math.round((r.costLeft * qty) / r.left);
    return { r, qty, amount };
  };
  const show = () => {
    let x;
    try { x = read(); } catch (err) {
      $('#rt-preview').innerHTML = html`<p class="bad-text">${err.message}</p>`.s;
      $('#rt-btn').disabled = true;
      return;
    }
    $('#rt-btn').disabled = false;
    const back = Math.max(0, x.amount - Math.max(0, s.owed));
    $('#rt-preview').innerHTML = html`<table class="sum">
      <tr><td>Price for one (what you paid this supplier)</td><td class="r">${rs(x.r.priceForOne)}</td></tr>
      <tr class="strong"><td>Taken off what the shop owes</td><td class="r">${rs(x.amount - back)}</td></tr>
      ${back > 0 ? html`<tr class="strong"><td>Supplier gives back cash</td><td class="r good-text">${rs(back)}</td></tr>` : ''}
      <tr><td>Shop will owe this supplier</td><td class="r">${rs(Math.max(0, s.owed - x.amount))}</td></tr>
    </table>`.s;
  };
  $('#rt-item').onchange = show;
  $('#rt-qty').oninput = show;
  show();
  $('#rt-btn').onclick = (e) => act(e.target, async () => {
    const x = read();
    if (!confirm(`Send back ${x.qty} x ${x.r.label} to ${s.name}?\nValue: ${rs(x.amount)}`)) return;
    const res = await post(`/api/suppliers/${id}/returns`, {
      variantId: x.r.variantId, qty: x.qty, date: readDate('#rt-date'), note: $('#rt-note').value,
    });
    alert(`Sent back. ${rs(res.offBill)} taken off the bill.` + (res.moneyBack > 0 ? `\nTake ${rs(res.moneyBack)} cash back from the supplier.` : ''));
    await renderSupplier(el, id);
  });
}
