// Screen switcher. The address after "#" decides which screen is shown,
// so the browser Back button works like in any website.
import { get, html, $, $$, setToday, showError, enhanceDates, noteNavigation } from './lib.js';
import * as home from './screens/home.js';
import * as saleNew from './screens/sale-new.js';
import * as sale from './screens/sale.js';
import * as lists from './screens/lists.js';
import * as customers from './screens/customers.js';
import * as products from './screens/products.js';
import * as stock from './screens/stock.js';
import * as expenses from './screens/expenses.js';
import * as reports from './screens/reports.js';
import * as settings from './screens/settings.js';

// [pattern, nav key, render function]
const ROUTES = [
  [/^\/$/, 'home', home.render],
  [/^\/sale\/new$/, 'sale', saleNew.render],
  [/^\/sale\/(\d+)$/, 'sales', sale.render],
  [/^\/pay$/, 'pay', lists.renderPay],
  [/^\/due$/, 'due', lists.renderDue],
  [/^\/sales$/, 'sales', lists.renderSales],
  [/^\/customers$/, 'customers', customers.renderList],
  [/^\/customer\/(\d+)$/, 'customers', customers.renderDetail],
  [/^\/products$/, 'products', products.render],
  [/^\/products\/all$/, 'products', products.renderAll],
  [/^\/products\/cat\/(\d+)$/, 'products', products.renderCategory],
  [/^\/product\/(\d+)$/, 'products', products.renderProduct],
  [/^\/purchase$/, 'purchase', stock.renderPurchase],
  [/^\/suppliers$/, 'suppliers', stock.renderSuppliers],
  [/^\/supplier\/(\d+)$/, 'suppliers', stock.renderSupplier],
  [/^\/expenses$/, 'expenses', expenses.render],
  [/^\/reports$/, 'reports', reports.render],
  [/^\/settings$/, 'settings', settings.render],
];

export let license = { state: 'missing' };

async function refreshStatus() {
  try {
    const s = await get('/api/status');
    license = s.license;
    setToday(s.today);
    const banner = $('#license-banner');
    const canWrite = ['valid', 'expiring'].includes(license.state);
    document.body.classList.toggle('read-only', !canWrite);
    if (license.state === 'valid') {
      banner.hidden = true;
    } else {
      banner.hidden = false;
      banner.className = `banner ${canWrite ? 'warn' : 'bad'}`;
      banner.innerHTML = html`${license.message || 'The license is not valid.'}
        ${canWrite ? '' : html` <a href="#/settings">Enter a license key</a>`}`.s;
    }
  } catch (err) {
    showError(err);
  }
}

let renderCount = 0;
let screensShown = 0;
async function route() {
  noteNavigation(++screensShown);
  const path = (location.hash.replace(/^#/, '') || '/').split('?')[0];
  const app = $('#app');
  const found = ROUTES.find(([re]) => re.test(path));
  if (!found) { location.hash = '#/'; return; }
  const [re, navKey, render] = found;
  const params = path.match(re).slice(1);
  $$('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === navKey));
  const myRender = ++renderCount;
  app.innerHTML = '<p class="muted">Loading...</p>';
  await refreshStatus();
  if (myRender !== renderCount) return; // the user already moved to another screen
  try {
    await render(app, ...params);
    window.scrollTo(0, 0);
  } catch (err) {
    app.innerHTML = html`<div class="card"><h2>This screen could not open</h2><p>${err.message}</p>
      <p><a href="#/">Go to Home</a></p></div>`.s;
  }
}

// Any date box a screen draws (now or later) gets the "type it or use the calendar" box.
new MutationObserver(() => enhanceDates($('#app'))).observe($('#app'), { childList: true, subtree: true });

window.addEventListener('hashchange', route);
route();
