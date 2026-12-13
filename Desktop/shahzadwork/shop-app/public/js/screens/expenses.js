// Expenses: rent, electricity, salary, tea... anything the shop spends that is not stock.
import {
  get, post, put, del, html, $, $$, rs, readMoney, moneyInput, today, niceDate, monthStart, act, toast, val, readRange,
  readDate, showError, ApiError,
} from '../lib.js';

const COMMON = ['Rent', 'Electricity bill', 'Salary', 'Tea / food', 'Transport', 'Repair', 'Other'];

export async function render(el) {
  el.innerHTML = html`
    <h1>Expenses</h1>
    <div class="card"><h2>Add expense</h2>
      <div class="grid4">
        <label>What for? *<input type="text" id="title" list="common" placeholder="e.g. Electricity bill"></label>
        <label>Amount *<input type="text" id="amount" inputmode="decimal"></label>
        <label>Date<input type="date" id="date" value="${today()}"></label>
        <label>Note<input type="text" id="note"></label>
      </div>
      <datalist id="common">${COMMON.map((c) => html`<option value="${c}">`)}</datalist>
      <button type="button" id="save">Save expense</button></div>
    <div class="card"><h2>Expenses list</h2>
      <div class="row"><label>From<input type="date" id="from" value="${monthStart(today())}"></label>
        <label>To<input type="date" id="to" value="${today()}"></label></div>
      <div id="list"></div></div>`.s;

  let expenses = [];
  const load = async () => {
    const { from, to } = readRange();
    ({ expenses } = await get(`/api/expenses?from=${from}&to=${to}`));
    const sum = expenses.reduce((a, x) => a + x.amount, 0);
    $('#list').innerHTML = expenses.length ? html`<table class="table">
      <thead><tr><th>Date</th><th>What for</th><th>Note</th><th class="r">Amount</th><th></th></tr></thead>
      <tbody>${expenses.map((x) => html`<tr><td>${niceDate(x.expense_date)}</td><td>${x.title}</td><td>${x.note || ''}</td>
        <td class="r">${rs(x.amount)}</td>
        <td class="nowrap r"><button type="button" class="link" data-edit="${x.id}">Edit</button>
          <button type="button" class="link danger" data-del="${x.id}">Delete</button></td></tr>
        <tr class="edit-row" data-edit-row="${x.id}" hidden><td colspan="5">
          <div class="grid4">
            <label>What for? *<input type="text" data-f="title" list="common" value="${x.title}"></label>
            <label>Amount *<input type="text" data-f="amount" inputmode="decimal" value="${moneyInput(x.amount)}"></label>
            <label>Date<input type="date" data-f="date" value="${x.expense_date}"></label>
            <label>Note<input type="text" data-f="note" value="${x.note || ''}"></label>
          </div>
          <button type="button" data-save="${x.id}">Save changes</button>
          <button type="button" class="link" data-cancel="${x.id}">Cancel</button></td></tr>`)}
      <tr class="strong"><td colspan="3">Total</td><td class="r">${rs(sum)}</td><td></td></tr></tbody></table>`.s
      : '<p class="muted">No expenses in these dates.</p>';

    const row = (id) => $(`[data-edit-row="${id}"]`);
    $$('[data-edit]').forEach((b) => { b.onclick = () => { row(b.dataset.edit).hidden = !row(b.dataset.edit).hidden; }; });
    $$('[data-cancel]').forEach((b) => { b.onclick = () => { row(b.dataset.cancel).hidden = true; }; });
    $$('[data-save]').forEach((b) => {
      b.onclick = () => act(b, async () => {
        const r = row(b.dataset.save);
        const date = $('[data-f="date"]', r).value;
        if (!date) throw new ApiError('Date: type a correct date, like 25-12-2026');
        await put(`/api/expenses/${b.dataset.save}`, {
          title: val('[data-f="title"]', r),
          amount: readMoney(val('[data-f="amount"]', r), 'Amount'),
          date,
          note: val('[data-f="note"]', r),
        });
        toast('Expense changed');
        await load();
      });
    });
    $$('[data-del]').forEach((b) => {
      b.onclick = () => act(b, async () => {
        const x = expenses.find((e) => e.id === Number(b.dataset.del));
        if (!confirm(`Delete this expense?\n${x.title}, ${rs(x.amount)} on ${niceDate(x.expense_date)}`)) return;
        await del(`/api/expenses/${x.id}`);
        toast('Expense deleted');
        await load();
      });
    });
  };
  const reload = () => load().catch(showError);
  $('#from').onchange = reload;
  $('#to').onchange = reload;
  $('#save').onclick = (e) => act(e.target, async () => {
    const amount = readMoney($('#amount').value, 'Amount');
    await post('/api/expenses', { title: val('#title'), amount, date: readDate('#date'), note: val('#note') });
    toast('Expense saved');
    $('#title').value = '';
    $('#amount').value = '';
    $('#note').value = '';
    await load();
  });
  await load();
}
