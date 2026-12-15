// Box to find a customer by name, phone or ID card, or add a new one on the spot.
import { get, post, html, $, act, toast, val } from '../lib.js';

// Puts the picker inside `box`. onPick(customer|null) is called when the choice changes.
export function customerPicker(box, onPick, initial = null) {
  let chosen = initial;

  function showChosen() {
    box.innerHTML = html`<div class="chosen">
      <span><strong>${chosen.name}</strong> ${chosen.phone ? ` - ${chosen.phone}` : ''}</span>
      <button type="button" class="secondary small" data-change>Change</button></div>`.s;
    $('[data-change]', box).onclick = () => { chosen = null; onPick(null); showSearch(); };
  }

  function showSearch() {
    box.innerHTML = html`
      <div class="row">
        <input type="text" data-q placeholder="Type name, phone or ID card">
        <button type="button" class="secondary" data-new>+ New customer</button>
      </div>
      <div data-results class="results"></div>
      <div data-newform hidden class="subcard">
        <h3>New customer</h3>
        <div class="grid3">
          <label>Name *<input type="text" data-name></label>
          <label>Phone *<input type="text" data-phone placeholder="e.g. 0300-1234567"></label>
          <label>ID card number<input type="text" data-idcard></label>
          <label>Address<input type="text" data-address></label>
          <label>Guarantor name<input type="text" data-gname></label>
          <label>Guarantor phone<input type="text" data-gphone></label>
        </div>
        <button type="button" data-save>Save customer</button>
      </div>`.s;
    const q = $('[data-q]', box);
    const results = $('[data-results]', box);
    let timer = null;
    async function search() {
      const text = q.value.trim();
      if (!text) { results.innerHTML = ''; return; }
      const { customers } = await get(`/api/customers?q=${encodeURIComponent(text)}`);
      if (q.value.trim() !== text) return;
      results.innerHTML = customers.length
        ? customers.slice(0, 8).map((c) => html`<button type="button" class="result" data-id="${c.id}">
            <strong>${c.name}</strong> <span class="muted">${c.phone || ''} ${c.id_card || ''}</span></button>`.s).join('')
        : html`<p class="muted">No customer found. Press "+ New customer" to add one.</p>`.s;
      results.querySelectorAll('[data-id]').forEach((b) => {
        b.onclick = () => {
          chosen = customers.find((c) => c.id === Number(b.dataset.id));
          onPick(chosen);
          showChosen();
        };
      });
    }
    q.oninput = () => { clearTimeout(timer); timer = setTimeout(() => search().catch(() => {}), 200); };
    $('[data-new]', box).onclick = () => {
      const form = $('[data-newform]', box);
      form.hidden = !form.hidden;
      if (!form.hidden) { $('[data-name]', box).value = q.value.trim(); $('[data-name]', box).focus(); }
    };
    $('[data-save]', box).onclick = (e) => act(e.target, async () => {
      const input = {
        name: val('[data-name]', box),
        phone: val('[data-phone]', box),
        idCard: val('[data-idcard]', box),
        address: val('[data-address]', box),
        guarantorName: val('[data-gname]', box),
        guarantorPhone: val('[data-gphone]', box),
      };
      const { id } = await post('/api/customers', input);
      chosen = { id, name: input.name.trim(), phone: input.phone.trim() };
      toast('Customer saved');
      onPick(chosen);
      showChosen();
    });
  }

  if (chosen) showChosen(); else showSearch();
  return { get: () => chosen };
}
