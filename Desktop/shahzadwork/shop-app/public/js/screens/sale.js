// One sale: what was sold, the month-by-month plan, payments received, and the
// three things you can do: receive a payment, close early (pay off), or give more time.
import { totalFor, planTotal, RATE_PERCENT, MAX_EXTEND } from '/shared/engine.js';
import {
  get, post, html, $, rs, readMoney, moneyInput, readWhole, today, niceDate, act, toast, statusPill, RECEIPT_LABEL, ApiError,
  readDate, backLink,
} from '../lib.js';

// Profit of this sale: in full when it is complete, and the part already received.
function profitRows(s) {
  if (s.returnedOn) {
    return html`<tr class="profit-row"><td>Profit<div class="muted small-text">item returned: money the shop kept</div></td>
      <td class="r">${rs(s.profitTotal)}</td></tr>`;
  }
  const done = s.saleType === 'cash' || s.status === 'closed';
  return html`<tr class="profit-row strong"><td>${done ? 'Total profit on this sale' : 'Total profit when fully paid'}</td>
      <td class="r">${rs(s.profitTotal)}</td></tr>
    <tr class="profit-row"><td>Profit earned so far<div class="muted small-text">from the money received till now</div></td>
      <td class="r">${rs(s.profitEarned)}</td></tr>`;
}

export async function render(el, saleId) {
  const s = await get(`/api/sales/${saleId}`);
  const isInst = s.saleType === 'installment';
  const open = s.status === 'open';
  // This sale's own commission % (chosen at the time of sale) and any change typed to the total.
  const R = s.ratePercent ?? RATE_PERCENT;
  const pl = { principal: s.principal, rateBp: Math.round(R * 100), adjustment: s.totalAdjust || 0 };
  const commissionFor = (months) => totalFor(s.principal, months, pl.rateBp) - s.principal;
  // " + Rs 10 changed by hand" (or minus), empty when the total was not changed.
  const adjText = pl.adjustment ? ` ${pl.adjustment > 0 ? '+' : '-'} ${rs(Math.abs(pl.adjustment))} rounding` : '';
  // Cash price changed by hand at sale time: items add up to a different amount.
  const itemsTotal = s.items.reduce((a, i) => a + i.qty * i.unit_price, 0);
  // Split an interest amount into the commission part and the hand-changed part (they always add up).
  const splitInterest = (interest, months) => {
    const c = Math.min(interest, Math.max(0, commissionFor(months)));
    return { commission: c, changed: interest - c };
  };
  const shown = splitInterest(s.interest, s.chargedMonths);

  el.innerHTML = html`
    ${backLink('#/sales')}
    <div class="title-row">
      <h1>Sale #${s.id} <span class="muted small-text">${niceDate(s.saleDate)}</span></h1>
      <button type="button" class="secondary no-print" onclick="window.print()">Print</button>
    </div>
    <div class="card">
      <div class="grid2">
        <div>
          <p><strong>Customer:</strong> ${s.customer
            ? html`<a href="#/customer/${s.customer.id}">${s.customer.name}</a> ${s.customer.phone || ''}` : 'Walk-in (cash)'}</p>
          <p><strong>Type:</strong> ${isInst ? `Installments, ${s.months} month(s)` : 'Cash'}</p>
          ${isInst || s.returnedOn ? html`<p><strong>Status:</strong> ${statusPill(s.status)}</p>` : ''}
          ${s.returnedOn ? html`<p class="bad-text"><strong>Item returned on ${niceDate(s.returnedOn)}.</strong>
            All money was paid back and the item went back into stock.</p>` : ''}
        </div>
        <div>
          ${isInst ? html`<table class="sum">
            <tr><td>Cash price</td><td class="r">${rs(s.cashTotal)}</td></tr>
            <tr><td>Advance</td><td class="r">${rs(s.advance)}</td></tr>
            <tr><td>Remaining amount</td><td class="r">${rs(s.principal)}</td></tr>
            <tr><td>${R}% for ${open ? `${s.chargedMonths} month(s)` : 'months used'}${open && s.chargedMonths < s.months
              ? ` (${s.months - s.chargedMonths} free month(s) given)` : ''}</td><td class="r">${rs(shown.commission)}</td></tr>
            ${shown.changed ? html`<tr><td>Rounding, to match the total typed at sale time</td><td class="r">${shown.changed > 0 ? '+ ' : '- '}${rs(Math.abs(shown.changed))}</td></tr>` : ''}
            <tr class="strong"><td>${s.returnedOn ? 'Total (before return)' : 'Total to pay'}</td><td class="r">${rs(s.totalToPay)}</td></tr>
            ${s.returnedOn ? '' : html`<tr><td>Paid so far (after advance)</td><td class="r">${rs(s.paidSoFar)}</td></tr>`}
            <tr class="strong"><td>Still to pay</td><td class="r big-num">${rs(Math.max(0, s.balance))}</td></tr>
            ${profitRows(s)}
          </table>` : html`<table class="sum"><tr class="strong"><td>Paid</td><td class="r big-num">${rs(s.cashTotal)}</td></tr>
            ${profitRows(s)}</table>`}
        </div>
      </div>
      <h3>Items</h3>
      <table class="table"><thead><tr><th>Item</th><th>Qty</th><th class="r">Price for one</th><th class="r">Amount</th></tr></thead>
        <tbody>${s.items.map((i) => html`<tr><td>${i.product_name} - ${i.variant_name}</td><td>${i.qty} ${i.unit}</td>
          <td class="r">${rs(i.unit_price)}</td><td class="r">${rs(i.qty * i.unit_price)}</td></tr>`)}
          ${itemsTotal !== s.cashTotal ? html`<tr><td colspan="3">Price changed by hand for this customer</td>
            <td class="r">${s.cashTotal > itemsTotal ? '+ ' : '- '}${rs(Math.abs(s.cashTotal - itemsTotal))}</td></tr>
            <tr class="strong"><td colspan="3">Price charged</td><td class="r">${rs(s.cashTotal)}</td></tr>` : ''}</tbody></table>
    </div>

    ${isInst && open ? html`
    <div class="card no-print" id="pay-card">
      <h2>Receive payment</h2>
      ${s.lateNow && s.lateNow.months > 0
        ? html`<p class="bad-text">Late: ${s.lateNow.months} month(s) not paid. To pay now: <strong>${rs(s.lateNow.amount)}</strong></p>`
        : s.next ? html`<p>This month (month ${s.next.no}, due ${niceDate(s.next.dueDate)}): <strong>${rs(s.next.amount)}</strong></p>` : ''}
      <p class="muted">If the customer pays less, the missing money is added to next month. If a month is not paid by its date, all of it moves to the next month.
        If they pay more, the extra is taken off next month.</p>
      <div class="grid3">
        <label>Amount received<input type="text" id="pay-amount" inputmode="decimal" value="${s.next ? moneyInput(s.next.amount) : ''}"></label>
        <label>Date<input type="date" id="pay-date" value="${today()}"></label>
      </div>
      <button type="button" id="pay-btn" class="big">Save payment</button>
    </div>

` : ''}

    <div class="${isInst ? 'grid2 side-tables' : ''}">
    ${isInst ? html`<div class="card">
      <h2>Month by month</h2>
      <table class="table"><thead><tr><th>Month</th><th>Due date</th><th class="r">Amount</th><th class="r">Paid</th><th></th></tr></thead>
        <tbody>${s.installments.map((r) => html`<tr class="${r.status === 'closed' ? 'done' : ''}">
          <td>${r.no}</td><td>${niceDate(r.dueDate)}</td>
          <td class="r">${rs(r.due + (r.moved || 0))}</td>
          <td class="r">${rs(r.received ?? r.paid)}</td>
          <td>${s.returnedOn && r.paid === 0 && !(r.moved > 0) ? html`<span class="pill muted">Cancelled (returned)</span>`
            : r.moved > 0 ? html`<span class="pill bad">Not paid</span>`
            : r.status === 'closed' && r.due === 0 && r.paid === 0 ? html`<span class="pill muted">Closed early</span>`
            : r.status === 'closed' && r.paid > 0 && (r.received ?? r.paid) === 0 ? html`<span class="pill good">Covered by extra paid</span>`
            : r.status === 'closed' ? html`<span class="pill good">Paid</span>`
            : (r.dueDate < today() ? html`<span class="pill bad">Late</span>` : html`<span class="pill muted">Not paid yet</span>`)}</td></tr>`)}
        </tbody></table>
    </div>` : ''}

    <div class="card">
      <h2>Money received for this sale</h2>
      ${s.receipts.length ? html`<table class="table"><thead><tr><th>Date</th><th>What</th><th>Note</th><th class="r">Amount</th></tr></thead>
        <tbody>${s.receipts.map((r) => html`<tr><td>${niceDate(r.receipt_date)}</td><td>${RECEIPT_LABEL[r.kind] || r.kind}</td>
          <td>${r.note || ''}</td><td class="r ${r.amount < 0 ? 'bad-text' : ''}">${rs(r.amount)}</td></tr>`)}</tbody></table>`
        : html`<p class="muted">Nothing received yet.</p>`}
    </div>
    </div>

    ${isInst && open ? html`
    <div class="grid3 no-print action-cards">
      <div class="card">
        <h2>Pay everything now (close early)</h2>
        <p>The customer pays ${R}% for ${s.payoff.monthsUsed} month(s):
          the months already paid or missed, plus this month.</p>
        <table class="sum">
          <tr><td>Remaining amount</td><td class="r">${rs(s.principal)}</td></tr>
          ${(() => {
            const m = Math.min(s.payoff.monthsUsed, s.chargedMonths);
            const sp = splitInterest(s.payoff.entitledTotal - s.principal, m);
            return html`<tr><td>${R}% x ${m} month(s)</td><td class="r">${rs(sp.commission)}</td></tr>
              ${sp.changed ? html`<tr><td>Rounding, to match the total typed at sale time</td><td class="r">${sp.changed > 0 ? '+ ' : '- '}${rs(Math.abs(sp.changed))}</td></tr>` : ''}`;
          })()}
          <tr><td>Correct total</td><td class="r">${rs(s.payoff.entitledTotal)}</td></tr>
          <tr><td>Already paid</td><td class="r">${rs(s.paidSoFar)}</td></tr>
          <tr class="strong">${s.payoff.amountDue >= 0
            ? html`<td>Customer pays now</td><td class="r big-num">${rs(s.payoff.amountDue)}</td>`
            : html`<td>Give back to customer (cash)</td><td class="r big-num good-text">${rs(-s.payoff.amountDue)}</td>`}</tr>
        </table>
        <label>Date<input type="date" id="payoff-date" value="${today()}"></label>
        <button type="button" id="payoff-btn">Close this account</button>
      </div>
      <div class="card">
        <h2>Give more time</h2>
        <label>Add how many months? (1 to ${MAX_EXTEND})<input type="number" id="ext-months" min="1" max="${MAX_EXTEND}" value="1"></label>
        <fieldset class="choice">
          <legend>Choose one</legend>
          <label class="inline"><input type="radio" name="ext-kind" value="charge" checked>
            Add ${R}% for each extra month</label>
          <label class="inline"><input type="radio" name="ext-kind" value="favour">
            No extra charge (favour): same total, just more time</label>
        </fieldset>
        <div id="ext-preview"></div>
        <label>Date<input type="date" id="ext-date" value="${today()}"></label>
        <button type="button" id="ext-btn">Give more time</button>
      </div>
      ${s.months > s.lowestMonths ? html`<div class="card">
        <h2>Fewer months</h2>
        <p class="muted">The customer wants to finish sooner. ${R}% is charged only for the new number of months.
          Months already paid stay (lowest: ${s.lowestMonths} month(s)).</p>
        <label>Remove how many months? (1 to ${s.months - s.lowestMonths})<input type="number" id="cut-months" min="1" max="${s.months - s.lowestMonths}" value="1"></label>
        <div id="cut-preview"></div>
        <label>Date<input type="date" id="cut-date" value="${today()}"></label>
        <button type="button" id="cut-btn">Make it fewer months</button>
      </div>` : ''}
    </div>` : ''}

    ${s.canReturn ? html`<div class="card no-print">
      <h2>Customer returns the item</h2>
      <p>The item(s) go back into stock and nothing more is owed. The customer has paid
        <strong>${rs(s.moneyPaid)}</strong> for this sale. You can give back all of it or less.</p>
      <div class="grid3">
        <label>Money to give back (up to ${rs(s.moneyPaid)})<input type="text" id="ret-amount" inputmode="decimal" value="${moneyInput(s.moneyPaid)}"></label>
      </div>
      <div id="ret-preview"></div>
      <div class="grid3">
        <label>Reason (optional)<input type="text" id="ret-note"></label>
        <label>Date<input type="date" id="ret-date" value="${today()}"></label>
      </div>
      <button type="button" id="ret-btn" class="danger">Return item and pay back</button>
    </div>` : ''}`.s;

  const reload = () => render(el, saleId);

  if (s.canReturn) {
    // Money to give back: checked while typing. What the shop keeps counts as profit.
    const readRefund = () => {
      const refund = readMoney($('#ret-amount').value, 'Money to give back');
      if (refund < 0) throw new ApiError('Money to give back cannot be less than 0');
      if (refund > s.moneyPaid) throw new ApiError(`Money to give back cannot be more than the customer paid (${rs(s.moneyPaid)})`);
      return refund;
    };
    const showRefund = () => {
      let refund;
      try { refund = readRefund(); } catch (err) {
        $('#ret-preview').innerHTML = html`<p class="bad-text">${err.message}</p>`.s;
        $('#ret-btn').disabled = true;
        return;
      }
      $('#ret-btn').disabled = false;
      const kept = s.moneyPaid - refund;
      $('#ret-preview').innerHTML = html`<table class="sum">
        <tr class="strong"><td>Give back to customer (cash)</td><td class="r big-num">${rs(refund)}</td></tr>
        <tr><td>Shop keeps${kept > 0 ? ' (counts as profit of this sale)' : ''}</td><td class="r ${kept > 0 ? 'good-text' : ''}">${rs(kept)}</td></tr>
      </table>`.s;
    };
    $('#ret-amount').oninput = showRefund;
    showRefund();
    $('#ret-btn').onclick = (e) => act(e.target, async () => {
      const refund = readRefund();
      const kept = s.moneyPaid - refund;
      if (!confirm(`Return this sale?\n\nGive back ${rs(refund)} cash to the customer.` +
        (kept > 0 ? `\nThe shop keeps ${rs(kept)} (counted as profit).` : '') +
        '\nThe item(s) go back into stock. This cannot be undone.')) return;
      const r = await post(`/api/sales/${s.id}/return`, { refund, date: readDate('#ret-date'), note: $('#ret-note').value });
      alert(`Item returned. Give back ${rs(r.refunded)} to the customer.` + (r.kept > 0 ? `\nShop keeps ${rs(r.kept)}.` : ''));
      await reload();
    });
  }

  if (!(isInst && open)) return;

  $('#pay-btn').onclick = (e) => act(e.target, async () => {
    const amount = readMoney($('#pay-amount').value, 'Amount');
    if (amount > s.balance) {
      if (!confirm(`This is more than the customer still owes (${rs(s.balance)}).\n` +
        `The extra ${rs(amount - s.balance)} will be shown as money to GIVE BACK. Continue?`)) return;
    } else if (!confirm(`Received ${rs(amount)} from ${s.customer ? s.customer.name : 'the customer'}. Save?`)) return;
    const r = await post(`/api/sales/${s.id}/payments`, { amount, date: readDate('#pay-date') });
    if (r.earlyFinish) {
      const f = r.earlyFinish;
      alert(`Payment saved. The account is finished early, in ${f.monthsUsed} month(s).\n\n` +
        `${R}% is charged only for ${f.monthsUsed} month(s).\n` +
        `Correct total: ${rs(f.entitledTotal)}\n\nGive back ${rs(r.refund)} to the customer.`);
    } else if (r.refund > 0) alert(`Payment saved.\n\nGive back ${rs(r.refund)} to the customer. It was more than needed.`);
    else toast('Payment saved');
    await reload();
  });

  $('#payoff-btn').onclick = (e) => act(e.target, async () => {
    const due = s.payoff.amountDue;
    const msg = due > 0 ? `Customer pays ${rs(due)} now and the account is closed.`
      : due < 0 ? `Give back ${rs(-due)} cash to the customer and the account is closed.`
        : 'Nothing more to pay. The account will be closed.';
    if (!confirm(`${msg}\n\nThis cannot be undone. Continue?`)) return;
    const r = await post(`/api/sales/${s.id}/payoff`, { date: readDate('#payoff-date') });
    alert(r.amountDue > 0 ? `Account closed. Collected ${rs(r.amountDue)}.`
      : r.amountDue < 0 ? `Account closed. Give back ${rs(-r.amountDue)} to the customer.` : 'Account closed.');
    await reload();
  });

  function extPreview() {
    const box = $('#ext-preview');
    let extra;
    try { extra = readWhole($('#ext-months').value, 'Months'); } catch (err) { box.innerHTML = html`<p class="bad-text">${err.message}</p>`.s; return null; }
    if (extra > MAX_EXTEND) { box.innerHTML = html`<p class="bad-text">At most ${MAX_EXTEND} months at once.</p>`.s; return null; }
    const withCharge = document.querySelector('input[name="ext-kind"]:checked').value === 'charge';
    const newMonths = s.months + extra;
    const charged = s.chargedMonths + (withCharge ? extra : 0);
    const newTotal = withCharge ? planTotal(pl, charged) : s.totalToPay;
    const left = newTotal - s.paidSoFar;
    const openMonths = s.installments.filter((r) => r.status === 'open').length + extra;
    box.innerHTML = html`<table class="sum">
      <tr><td>New number of months</td><td class="r">${newMonths}</td></tr>
      ${withCharge
        ? html`<tr><td>New total (${rs(s.principal)} + ${R}% x ${charged}${adjText})</td><td class="r">${rs(newTotal)}</td></tr>
          <tr><td>Extra charge</td><td class="r">${rs(newTotal - s.totalToPay)}</td></tr>`
        : html`<tr><td>Total (no change)</td><td class="r">${rs(newTotal)}</td></tr>
          <tr><td>Extra charge</td><td class="r">Rs 0</td></tr>`}
      <tr><td>Already paid</td><td class="r">${rs(s.paidSoFar)}</td></tr>
      <tr class="strong"><td>Still to pay after this</td><td class="r">${rs(left)}</td></tr>
      <tr><td>About each month (${openMonths} month(s) left)</td><td class="r">${rs(Math.floor(left / openMonths))}</td></tr></table>`.s;
    return { extra, newMonths, newTotal, withCharge, left };
  }
  $('#ext-months').oninput = extPreview;
  document.querySelectorAll('input[name="ext-kind"]').forEach((r) => { r.onchange = extPreview; });
  extPreview();

  function cutPreview() {
    const box = $('#cut-preview');
    let fewer;
    try { fewer = readWhole($('#cut-months').value, 'Months'); } catch (err) { box.innerHTML = html`<p class="bad-text">${err.message}</p>`.s; return null; }
    const newMonths = s.months - fewer;
    if (fewer < 1 || newMonths < s.lowestMonths) {
      box.innerHTML = html`<p class="bad-text">You can remove 1 to ${s.months - s.lowestMonths} month(s).</p>`.s; return null;
    }
    const charged = Math.min(s.chargedMonths, newMonths);
    const newTotal = planTotal(pl, charged);
    const left = newTotal - s.paidSoFar;
    if (left <= 0) {
      box.innerHTML = html`<p class="bad-text">The customer has already paid ${rs(s.paidSoFar)}, which covers the total for ${newMonths} month(s) (${rs(newTotal)}). Use "Pay everything now" instead.</p>`.s;
      return null;
    }
    const openMonths = newMonths - s.installments.filter((r) => r.no <= newMonths && r.status === 'closed').length;
    box.innerHTML = html`<table class="sum">
      <tr><td>New number of months</td><td class="r">${newMonths}</td></tr>
      <tr><td>New total (${rs(s.principal)} + ${R}% x ${charged}${adjText})</td><td class="r">${rs(newTotal)}</td></tr>
      <tr><td>Customer saves</td><td class="r good-text">${rs(s.totalToPay - newTotal)}</td></tr>
      <tr><td>Already paid</td><td class="r">${rs(s.paidSoFar)}</td></tr>
      <tr class="strong"><td>Still to pay after this</td><td class="r">${rs(left)}</td></tr>
      <tr><td>About each month (${openMonths} month(s) left)</td><td class="r">${rs(Math.floor(left / openMonths))}</td></tr></table>`.s;
    return { fewer, newMonths, newTotal, left };
  }
  if ($('#cut-btn')) {
    $('#cut-months').oninput = cutPreview;
    cutPreview();
    $('#cut-btn').onclick = (e) => act(e.target, async () => {
      const p = cutPreview();
      if (!p) throw new ApiError('Check the number of months.');
      if (!confirm(`Make this plan ${p.newMonths} month(s) instead of ${s.months}?\n\nNew total: ${rs(p.newTotal)}\nStill to pay: ${rs(p.left)}`)) return;
      await post(`/api/sales/${s.id}/shorten`, { fewerMonths: p.fewer, date: readDate('#cut-date') });
      toast('Months reduced. The plan was updated.');
      await reload();
    });
  }

  $('#ext-btn').onclick = (e) => act(e.target, async () => {
    const p = extPreview();
    if (!p) throw new ApiError('Check the number of months.');
    const kind = p.withCharge ? `with ${R}% for each extra month` : 'as a FAVOUR (no extra charge)';
    if (!confirm(`Give ${p.extra} more month(s) ${kind}?\n\nNew total: ${rs(p.newTotal)}\nStill to pay: ${rs(p.left)}`)) return;
    await post(`/api/sales/${s.id}/extend`, { extraMonths: p.extra, withCharge: p.withCharge, date: readDate('#ext-date') });
    toast('More time given. The plan was updated.');
    await reload();
  });
}
