// Products: Category -> Product -> Variety (each variety has its own name, price and stock).
// Example: Solar -> Solar panel -> "Simple" 20,000 and "AC DC" 240,000.
// Screens: categories (start), one category, all products, one product.
import {
  get, post, put, del, html, $, $$, rs, readMoney, moneyInput, readWhole, today, act, toast, val, go, ApiError,
  shrinkImage, productImageUrl, backLink, niceDate, readDate,
} from '../lib.js';

async function loadCatalog() {
  const { categories } = await get('/api/catalog');
  const products = categories.flatMap((c) => c.products.map((p) => ({ ...p, categoryName: c.name })));
  return { categories, products };
}

function activeVariants(p) { return p.variants.filter((v) => v.active); }
function stockOf(p) { return activeVariants(p).reduce((a, v) => a + v.stock, 0); }
function priceText(p) {
  const prices = activeVariants(p).map((v) => v.cash_price);
  if (!prices.length) return 'No price yet';
  const lo = Math.min(...prices);
  const hi = Math.max(...prices);
  return lo === hi ? rs(lo) : `${rs(lo)} - ${rs(hi)}`;
}
function picture(p, cls = 'tile-pic') {
  const src = productImageUrl(p.id, p.image_version);
  return src ? html`<img class="${cls}" src="${src}" alt="" loading="lazy">`
    : html`<span class="${cls} empty">No picture</span>`;
}

function productTile(p, showCategory = false) {
  const stock = stockOf(p);
  const hasPrice = activeVariants(p).length > 0;
  return html`<a class="tile ${p.active ? '' : 'inactive'}" href="#/product/${p.id}">
    <div class="tile-img">${picture(p)}</div>
    <div class="tile-body">
      <div class="tile-name">${p.name}</div>
      ${showCategory ? html`<div class="muted small-text">${p.categoryName}</div>` : ''}
      <div class="tile-price ${hasPrice ? '' : 'muted'}">${priceText(p)}</div>
      <div class="tile-meta">
        ${p.active ? (hasPrice ? html`<span class="pill ${stock > 0 ? 'good' : 'bad'}">In stock: ${stock}</span>` : html`<span class="pill warn">Add price</span>`)
          : html`<span class="pill muted">Hidden</span>`}
        ${activeVariants(p).length > 1 ? html`<span class="pill muted">${activeVariants(p).length} types</span>` : ''}
      </div>
    </div></a>`;
}

function productGrid(list, showCategory) {
  if (!list.length) return html`<p class="muted">No products here yet.</p>`;
  // Hidden products go last.
  const sorted = [...list].sort((a, b) => b.active - a.active);
  return html`<div class="tile-grid">${sorted.map((p) => productTile(p, showCategory))}</div>`;
}

function matches(p, words) {
  const text = `${p.name} ${p.categoryName} ${p.variants.map((v) => v.name).join(' ')}`.toLowerCase();
  return words.every((w) => text.includes(w));
}
function searchWords(text) { return text.toLowerCase().split(/\s+/).filter(Boolean); }

// ---------- Start: all categories ----------
export async function render(el) {
  const { categories, products } = await loadCatalog();

  el.innerHTML = html`
    <div class="title-row"><h1>Products</h1>
      <a class="btn secondary" href="#/purchase">Add Stock</a></div>
    <div class="row"><input type="search" id="find" class="grow" placeholder="Find a product, for example: fan, geyser, Sohrab"></div>
    <div id="area"></div>`.s;

  const drawCategories = () => {
    $('#area').innerHTML = html`<div class="tile-grid">
      <a class="tile cat-tile all-tile" href="#/products/all">
        <div class="tile-img"><span class="all-icon">▦</span></div>
        <div class="tile-body"><div class="tile-name">Show all products</div>
          <div class="muted">${products.length} product(s)</div></div></a>
      ${categories.map((c) => {
        const withPic = c.products.find((p) => p.image_version && p.active) || c.products.find((p) => p.image_version);
        const active = c.products.filter((p) => p.active);
        return html`<a class="tile cat-tile" href="#/products/cat/${c.id}">
          <div class="tile-img">${withPic ? picture(withPic) : html`<span class="tile-pic empty">No picture</span>`}</div>
          <div class="tile-body"><div class="tile-name">${c.name}</div>
            <div class="muted">${active.length} product(s)</div></div></a>`;
      })}
      <div class="tile add-tile">
        <div class="tile-body"><div class="tile-name">+ Add category</div>
          <input type="text" id="cat-name" placeholder="e.g. Solar, Fridge">
          <button type="button" id="cat-add">Add category</button></div></div>
    </div>`.s;
    $('#cat-add').onclick = (e) => act(e.target, async () => {
      const name = val('#cat-name').trim();
      if (!name) throw new ApiError('Type the category name.');
      const { id } = await post('/api/categories', { name });
      toast('Category added. Now add its products.');
      go(`#/products/cat/${id}`);
    });
    $('#cat-name').onkeydown = (e) => { if (e.key === 'Enter') $('#cat-add').click(); };
  };

  $('#find').oninput = () => {
    const words = searchWords($('#find').value);
    if (!words.length) { drawCategories(); return; }
    const found = products.filter((p) => matches(p, words));
    $('#area').innerHTML = html`<p class="muted">${found.length} product(s) found</p>${productGrid(found, true)}`.s;
  };
  drawCategories();
}

// ---------- All products ----------
export async function renderAll(el) {
  const { categories, products } = await loadCatalog();
  el.innerHTML = html`
    ${backLink('#/products', 'Back')}
    <h1>All products <span class="muted small-text">${products.length}</span></h1>
    <div class="row">
      <input type="search" id="find" class="grow" placeholder="Find a product">
      <label>Category<select id="cat"><option value="">All categories</option>
        ${categories.map((c) => html`<option value="${c.id}">${c.name}</option>`)}</select></label>
      <label>Show<select id="show"><option value="">All</option><option value="instock">In stock</option>
        <option value="out">Out of stock</option><option value="noprice">No price yet</option></select></label>
    </div>
    <div id="area"></div>`.s;
  const draw = () => {
    const words = searchWords($('#find').value);
    const cat = Number($('#cat').value);
    const show = $('#show').value;
    const list = products.filter((p) => matches(p, words) && (!cat || p.category_id === cat)
      && (!show || (show === 'instock' && stockOf(p) > 0) || (show === 'out' && activeVariants(p).length && stockOf(p) === 0)
        || (show === 'noprice' && !activeVariants(p).length)));
    $('#area').innerHTML = html`<p class="muted">${list.length} product(s)</p>${productGrid(list, true)}`.s;
  };
  $('#find').oninput = draw;
  $('#cat').onchange = draw;
  $('#show').onchange = draw;
  draw();
}

// ---------- One category ----------
export async function renderCategory(el, catId) {
  const { categories, products } = await loadCatalog();
  const c = categories.find((x) => x.id === Number(catId));
  if (!c) throw new ApiError('This category was not found.');
  const list = products.filter((p) => p.category_id === c.id);

  el.innerHTML = html`
    ${backLink('#/products', 'Back')}
    <div class="title-row"><h1>${c.name} <span class="muted small-text">${list.length} product(s)</span></h1>
      <div>
        <button type="button" class="secondary" id="rename">Rename</button>
        <button type="button" class="link danger" id="delete">Delete category</button>
      </div></div>
    <div class="card"><h2>Add product to ${c.name}</h2>
      <div class="row"><input type="text" id="prod-name" class="grow" placeholder="Product name, e.g. Sohrab Fan AC/DC">
        <button type="button" id="prod-add">Add product</button></div>
      <p class="muted small-text">After adding, you will set its picture and price.</p></div>
    <div class="row"><input type="search" id="find" class="grow" placeholder="Find in ${c.name}"></div>
    <div id="area"></div>`.s;

  const draw = () => {
    const words = searchWords($('#find').value);
    $('#area').innerHTML = productGrid(list.filter((p) => matches(p, words)), false).s;
  };
  $('#find').oninput = draw;
  draw();

  $('#prod-add').onclick = (e) => act(e.target, async () => {
    const name = val('#prod-name').trim();
    if (!name) throw new ApiError('Type the product name.');
    const { id } = await post('/api/products', { categoryId: c.id, name });
    toast('Product added. Now add its picture and price.');
    go(`#/product/${id}`);
  });
  $('#prod-name').onkeydown = (e) => { if (e.key === 'Enter') $('#prod-add').click(); };
  $('#rename').onclick = (e) => act(e.target, async () => {
    const name = prompt('New name for the category:', c.name);
    if (name === null) return;
    await put(`/api/categories/${c.id}`, { name });
    toast('Renamed');
    await renderCategory(el, catId);
  });
  $('#delete').onclick = (e) => act(e.target, async () => {
    if (list.length) throw new ApiError(`"${c.name}" has ${list.length} product(s). Only an empty category can be deleted. Move its products to another category, or delete them.`);
    if (!confirm(`Delete the category "${c.name}"?`)) return;
    await del(`/api/categories/${c.id}`);
    toast('Category deleted');
    go('#/products');
  });
}

// ---------- One product ----------
function varietyForm(v = {}) {
  return html`<div class="grid4">
    <label>Type / variety *<input type="text" data-f="name" value="${v.name || ''}" placeholder="e.g. AC DC, 56 inch"></label>
    <label>Unit<input type="text" data-f="unit" value="${v.unit || 'piece'}"></label>
    <label>Supplier price (cost)<input type="text" data-f="cost" inputmode="decimal" value="${v.supplier_cost !== undefined ? moneyInput(v.supplier_cost) : ''}"></label>
    <label>Cash sale price *<input type="text" data-f="price" inputmode="decimal" value="${v.cash_price !== undefined ? moneyInput(v.cash_price) : ''}"></label>
  </div>`;
}
function readVariety(root) {
  return {
    name: val('[data-f="name"]', root),
    unit: val('[data-f="unit"]', root) || 'piece',
    supplierCost: readMoney(val('[data-f="cost"]', root), 'Supplier price', { allowEmpty: true }),
    cashPrice: readMoney(val('[data-f="price"]', root), 'Cash sale price'),
  };
}

export async function renderProduct(el, productId) {
  const [{ categories, products }, { suppliers }, { purchases }] = await Promise.all([
    loadCatalog(), get('/api/suppliers'), get(`/api/products/${productId}/purchases`),
  ]);
  const p = products.find((x) => x.id === Number(productId));
  if (!p) throw new ApiError('This product was not found.');
  const reload = () => renderProduct(el, productId);
  const noVariants = p.variants.length === 0;
  const sellable = p.variants.filter((v) => v.active);

  el.innerHTML = html`
    ${backLink(`#/products/cat/${p.category_id}`, 'Back')}
    <div class="product-page">
      <div class="card pic-card">
        ${picture(p, 'big-pic')}
        <div class="pic-actions">
          <label class="btn secondary small file-btn">${p.image_version ? 'Change picture' : 'Add picture'}
            <input type="file" accept="image/jpeg,image/png,image/webp" id="img" hidden></label>
          ${p.image_version ? html`<button type="button" class="link" id="img-remove">Remove picture</button>` : ''}
        </div>
      </div>
      <div class="card">
        <h1>${p.name} ${p.active ? '' : html`<span class="pill muted">Hidden</span>`}</h1>
        <p class="big-num">${priceText(p)}</p>
        <p>In stock: <strong>${stockOf(p)}</strong></p>
        <label>Category<select id="move">${categories.map((c) => html`<option value="${c.id}" ${c.id === p.category_id ? 'selected' : ''}>${c.name}</option>`)}</select></label>
        <div class="row">
          ${sellable.length ? html`<button type="button" class="big-action" id="open-stock">+ Add stock</button>` : ''}
          <button type="button" class="secondary" id="rename">Rename</button>
          <button type="button" class="secondary" id="toggle">${p.active ? 'Hide (stop selling)' : 'Show again'}</button>
          <button type="button" class="danger" id="delete-product">Delete product</button>
        </div>
        ${sellable.length ? '' : html`<p class="muted small-text">Add a type and price below first, then you can add stock.</p>`}
      </div>
    </div>
    ${sellable.length ? html`<div class="card stock-card" id="stock-card" hidden>
      <div class="title-row"><h2>Add stock: ${p.name}</h2><button type="button" class="link" id="stock-close">Close</button></div>
      <div class="grid3">
        <label>Type *<select id="sf-var">${sellable.map((v) => html`<option value="${v.id}">${v.name} (in stock: ${v.stock})</option>`)}</select></label>
        <label>Bought from (supplier) *<select id="sf-sup">
          <option value="">Choose supplier...</option>
          ${suppliers.map((s) => html`<option value="${s.id}">${s.name}${s.phone ? ` (${s.phone})` : ''}${s.owed > 0 ? ` - shop owes ${rs(s.owed)}` : ''}</option>`)}
          <option value="new">+ New supplier</option></select></label>
        <label>Date<input type="date" id="sf-date" value="${today()}"></label>
      </div>
      <div class="grid3" id="sf-new-sup" hidden>
        <label>New supplier name *<input type="text" id="sf-sup-name"></label>
        <label>Phone number *<input type="text" id="sf-sup-phone" inputmode="tel" placeholder="e.g. 0300-1234567"></label>
      </div>
      <div class="grid3">
        <label>How many (units) *<input type="text" id="sf-qty" inputmode="numeric" value="1"></label>
        <label>Supplier price for one *<input type="text" id="sf-cost" inputmode="decimal"></label>
        <label>Paid to supplier now<input type="text" id="sf-paid" inputmode="decimal" value="0"></label>
      </div>
      <div class="stock-sum" id="sf-sum"></div>
      <button type="button" class="big-action" id="sf-save">Save stock</button>
    </div>` : ''}
    <div class="card"><h2>Types and prices</h2>
      ${p.variants.length ? html`<table class="table">
        <thead><tr><th>Type</th><th>Unit</th><th class="r">Supplier price</th><th class="r">Cash price</th><th class="r">Stock</th><th></th></tr></thead>
        <tbody>${p.variants.map((v) => html`
          <tr class="${v.active ? '' : 'inactive'}"><td>${v.name}${v.active ? '' : ' (hidden)'}</td><td>${v.unit}</td>
            <td class="r">${rs(v.supplier_cost)}</td><td class="r">${rs(v.cash_price)}</td>
            <td class="r ${v.stock <= 0 ? 'bad-text' : ''}">${v.stock}</td>
            <td class="nowrap r">${v.active ? html`<button type="button" class="link" data-stock-add="${v.id}">+ Add stock</button>` : ''}
              <button type="button" class="link" data-edit-var="${v.id}">Edit</button></td></tr>
          <tr class="edit-row" data-edit-row="${v.id}" hidden><td colspan="6">
            ${varietyForm(v)}
            <label class="radio"><input type="checkbox" data-f="active" ${v.active ? 'checked' : ''}> Can be sold (untick to hide)</label>
            <button type="button" data-save-var="${v.id}">Save</button>
            <p class="muted small-text">Changing a price does not change old sales.</p></td></tr>`)}
        </tbody></table>` : html`<div class="status warn">This product has no price yet. Add its type and price below.</div>`}
      <details class="add-var" ${noVariants ? 'open' : ''}><summary>+ Add a type and price</summary>
        <div id="new-var">${varietyForm({ name: noVariants ? 'Standard' : '' })}
          <button type="button" id="add-var">Add</button></div>
      </details>
      <p class="muted small-text">Stock goes up with "+ Add stock" and down when you sell.
        If a stock entry was typed wrongly, fix it in "Bought from" below.</p>
    </div>
    <div class="card"><h2>Bought from</h2>
      ${purchases.length ? html`<table class="table">
        <thead><tr><th>Date</th><th>Supplier</th><th>Type</th><th class="r">Units</th><th class="r">Price for one</th><th class="r">Amount</th><th></th></tr></thead>
        <tbody>${purchases.map((x) => html`<tr><td>${niceDate(x.purchase_date)}</td>
          <td>${x.supplier_id ? html`<a href="#/supplier/${x.supplier_id}">${x.supplier_name}</a>` : html`<span class="muted">No supplier</span>`}</td>
          <td>${x.variant_name}</td><td class="r">${x.qty}</td><td class="r">${rs(x.unit_cost)}</td><td class="r">${rs(x.amount)}</td>
          <td class="nowrap r"><button type="button" class="link" data-pi-edit="${x.item_id}">Edit</button>
            <button type="button" class="link danger-text" data-pi-del="${x.item_id}">Delete</button></td></tr>
          <tr class="edit-row" data-pi-row="${x.item_id}" hidden><td colspan="7">
            <div class="grid3">
              <label>How many (units) *<input type="text" inputmode="numeric" data-pi-qty value="${x.qty}"></label>
              <label>Supplier price for one *<input type="text" inputmode="decimal" data-pi-cost value="${moneyInput(x.unit_cost)}"></label>
              <label>Date<input type="date" data-pi-date value="${x.purchase_date}"></label>
            </div>
            <div class="stock-sum" data-pi-sum></div>
            <button type="button" data-pi-save="${x.item_id}">Save changes</button>
            <p class="muted small-text">Stock and the supplier's account change with it. Money already paid is kept.
              To pay the supplier, open the supplier.</p></td></tr>`)}
        </tbody></table>` : html`<p class="muted">No stock bought yet.</p>`}
    </div>`.s;

  // ----- Add stock form -----
  const card = $('#stock-card');
  const openStock = (variantId) => {
    if (!card) return;
    card.hidden = false;
    if (variantId) $('#sf-var').value = String(variantId);
    fillCost();
    card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const fillCost = () => {
    const v = sellable.find((x) => x.id === Number($('#sf-var').value));
    $('#sf-cost').value = v ? moneyInput(v.supplier_cost) : '';
    showSum();
  };
  const readSum = () => {
    let qty = 0; let cost = 0; let paid = 0;
    try { qty = readWhole($('#sf-qty').value, 'How many', { min: 1 }); } catch { qty = 0; }
    try { cost = readMoney($('#sf-cost').value, 'Supplier price'); } catch { cost = 0; }
    try { paid = readMoney($('#sf-paid').value, 'Paid now', { allowEmpty: true }); } catch { paid = 0; }
    return { qty, cost, paid, total: qty * cost };
  };
  const showSum = () => {
    const sup = $('#sf-sup').value;
    $('#sf-new-sup').hidden = sup !== 'new';
    const none = sup === 'none';
    $('#sf-paid').disabled = none;
    const { total, paid } = readSum();
    if (none) $('#sf-paid').value = moneyInput(total);
    const owe = none ? 0 : Math.max(0, total - paid);
    $('#sf-sum').innerHTML = html`<div>Total: <strong>${rs(total)}</strong></div>
      ${none ? html`<div class="muted">Paid in full now.</div>`
        : html`<div>Paid now: <strong>${rs(Math.min(paid, total))}</strong></div>
          <div class="${owe > 0 ? 'bad-text' : ''}">Shop will owe this supplier: <strong>${rs(owe)}</strong>
          <span class="muted small-text">(added to the supplier's account; pay it later from Suppliers)</span></div>`}`.s;
  };
  if (card && sellable.length) {
    $('#open-stock').onclick = () => openStock();
    $('#stock-close').onclick = () => { card.hidden = true; };
    $('#sf-var').onchange = fillCost;
    $('#sf-sup').onchange = showSum;
    ['#sf-qty', '#sf-cost', '#sf-paid'].forEach((s) => { $(s).oninput = showSum; });
    $('#sf-save').onclick = (e) => act(e.target, async () => {
      const sup = $('#sf-sup').value;
      if (!sup) throw new ApiError('Choose the supplier, or "+ New supplier".');
      const variantId = Number($('#sf-var').value);
      const qty = readWhole($('#sf-qty').value, 'How many', { min: 1 });
      const unitCost = readMoney($('#sf-cost').value, 'Supplier price for one');
      const total = qty * unitCost;
      const paidNow = sup === 'none' ? total : readMoney($('#sf-paid').value, 'Paid now', { allowEmpty: true });
      if (paidNow > total) throw new ApiError('Paid now cannot be more than the total.');
      const date = readDate('#sf-date');
      let supplierId = sup === 'none' ? null : Number(sup);
      if (sup === 'new') {
        if (!val('#sf-sup-name').trim()) throw new ApiError('Type the new supplier name.');
        if (!val('#sf-sup-phone').trim()) throw new ApiError('Type the new supplier phone number.');
        supplierId = (await post('/api/suppliers', { name: val('#sf-sup-name'), phone: val('#sf-sup-phone') })).id;
      }
      await post('/api/purchases', { supplierId, date, paidNow, lines: [{ variantId, qty, unitCost }] });
      const owe = supplierId ? total - paidNow : 0;
      toast(`Stock added: ${qty}.${owe > 0 ? ` Shop now owes the supplier ${rs(owe)} more.` : ''}`);
      await reload();
    });
  }
  $$('[data-stock-add]').forEach((b) => { b.onclick = () => openStock(b.dataset.stockAdd); });

  $('#img').onchange = () => act($('#img').closest('label'), async () => {
    const file = $('#img').files[0];
    if (!file) return;
    await put(`/api/products/${p.id}/image`, { data: await shrinkImage(file) });
    toast('Picture saved');
    await reload();
  });
  if ($('#img-remove')) {
    $('#img-remove').onclick = (e) => act(e.target, async () => {
      if (!confirm('Remove the picture of this product?')) return;
      await del(`/api/products/${p.id}/image`);
      toast('Picture removed');
      await reload();
    });
  }
  $('#rename').onclick = (e) => act(e.target, async () => {
    const name = prompt('New name for the product:', p.name);
    if (name === null) return;
    await put(`/api/products/${p.id}`, { name });
    toast('Renamed');
    await reload();
  });
  $('#toggle').onclick = (e) => act(e.target, async () => {
    await put(`/api/products/${p.id}`, { active: !p.active });
    toast(p.active ? 'Hidden. It will not show in New Sale.' : 'Shown again');
    await reload();
  });
  $('#move').onchange = (e) => act(e.target, async () => {
    const to = categories.find((c) => c.id === Number(e.target.value));
    if (!confirm(`Move ${p.name} to ${to.name}?`)) { e.target.value = String(p.category_id); return; }
    await put(`/api/products/${p.id}`, { categoryId: to.id });
    toast(`Moved to ${to.name}`);
    await reload();
  });
  $('#add-var').onclick = (e) => act(e.target, async () => {
    await post('/api/variants', { productId: p.id, ...readVariety($('#new-var')) });
    toast('Saved. Stock is 0: use Add Stock to put items in.');
    await reload();
  });
  $$('[data-edit-var]').forEach((b) => {
    b.onclick = () => { const row = $(`[data-edit-row="${b.dataset.editVar}"]`); row.hidden = !row.hidden; };
  });
  $$('[data-save-var]').forEach((b) => {
    b.onclick = () => act(b, async () => {
      const row = $(`[data-edit-row="${b.dataset.saveVar}"]`);
      await put(`/api/variants/${b.dataset.saveVar}`, { ...readVariety(row), active: $('[data-f="active"]', row).checked });
      toast('Saved');
      await reload();
    });
  });
  $('#delete-product').onclick = (e) => act(e.target, async () => {
    const left = stockOf(p) + p.variants.filter((v) => !v.active).reduce((a, v) => a + v.stock, 0);
    if (left > 0) throw new ApiError(`Cannot delete ${p.name}: ${left} still in the shop. Sell them, or fix or delete its stock entries in "Bought from" first.`);
    if (!confirm(`Delete ${p.name}? It will be removed from Products and New Sale. Old sales and supplier records stay.`)) return;
    await del(`/api/products/${p.id}`);
    toast(`${p.name} deleted`);
    location.hash = `#/products/cat/${p.category_id}`;
  });

  // ----- Fix or delete a stock entry ("Bought from") -----
  const moneyBackText = (r) => (r.movedToOtherBills > 0 ? ` ${rs(r.movedToOtherBills)} already paid on this entry now counts towards this supplier's other bills.` : '')
    + (r.moneyBack > 0 ? ` The shop had paid more than it owes: ${rs(r.moneyBack)} counted as money back from the supplier.` : '');
  $$('[data-pi-edit]').forEach((b) => {
    b.onclick = () => { const row = $(`[data-pi-row="${b.dataset.piEdit}"]`); row.hidden = !row.hidden; if (!row.hidden) $('[data-pi-qty]', row).oninput(); };
  });
  $$('[data-pi-row]').forEach((row) => {
    const x = purchases.find((r) => r.item_id === Number(row.dataset.piRow));
    const sum = $('[data-pi-sum]', row);
    const show = () => {
      let qty; let cost;
      try { qty = readWhole($('[data-pi-qty]', row).value, 'How many', { min: 1 }); cost = readMoney($('[data-pi-cost]', row).value, 'Price'); } catch {
        sum.textContent = 'Type the units (1 or more) and the price for one.'; return;
      }
      const amount = qty * cost;
      const diff = amount - x.amount;
      sum.innerHTML = html`<div>Was: ${x.qty} x ${rs(x.unit_cost)} = <strong>${rs(x.amount)}</strong></div>
        <div>Now: ${qty} x ${rs(cost)} = <strong>${rs(amount)}</strong></div>
        <div class="${diff > 0 ? 'bad-text' : ''}">${diff === 0 ? 'Amount is the same.'
          : diff > 0 ? `Shop will owe ${x.supplier_name} ${rs(diff)} more.` : `Shop will owe ${x.supplier_name} ${rs(-diff)} less.`}</div>`.s;
    };
    $('[data-pi-qty]', row).oninput = show;
    $('[data-pi-cost]', row).oninput = show;
    $('[data-pi-save]', row).onclick = (e) => act(e.target, async () => {
      const qty = readWhole($('[data-pi-qty]', row).value, 'How many', { min: 1 });
      const unitCost = readMoney($('[data-pi-cost]', row).value, 'Supplier price for one');
      const date = readDate($('[data-pi-date]', row));
      const r = await put(`/api/purchase-items/${x.item_id}`, { qty, unitCost, date });
      toast(`Stock entry saved.${moneyBackText(r)}`);
      await reload();
    });
  });
  $$('[data-pi-del]').forEach((b) => {
    b.onclick = () => act(b, async () => {
      const x = purchases.find((r) => r.item_id === Number(b.dataset.piDel));
      if (!confirm(`Delete this stock entry? ${x.qty} x ${x.variant_name} from ${x.supplier_name} (${rs(x.amount)}).\nStock goes down by ${x.qty} and the supplier's bill goes down by ${rs(x.amount)}.`)) return;
      const r = await del(`/api/purchase-items/${x.item_id}`);
      toast(`Stock entry deleted.${moneyBackText(r)}`);
      await reload();
    });
  });
}
