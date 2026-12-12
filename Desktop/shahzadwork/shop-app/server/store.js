// Database layer: every business action lives here.
// Each action that changes several tables runs inside one transaction,
// so a half-saved sale can never happen.
import { DatabaseSync } from 'node:sqlite';
import {
  createPlan, applyPayment, payoffFigures, closeAllRows, extendPlan,
  currentInstallment, addMonths, MAX_MONTHS, MAX_EXTEND, RATE_PERCENT,
} from '../shared/engine.js';

const SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE
);
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  name TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS variants (
  id INTEGER PRIMARY KEY,
  product_id INTEGER NOT NULL REFERENCES products(id),
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT 'piece',
  supplier_cost INTEGER NOT NULL DEFAULT 0,
  cash_price INTEGER NOT NULL,
  stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS stock_moves (
  id INTEGER PRIMARY KEY,
  variant_id INTEGER NOT NULL REFERENCES variants(id),
  qty INTEGER NOT NULL,
  reason TEXT NOT NULL,
  ref TEXT,
  move_date TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS suppliers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  address TEXT,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS purchases (
  id INTEGER PRIMARY KEY,
  supplier_id INTEGER REFERENCES suppliers(id),
  purchase_date TEXT NOT NULL,
  total INTEGER NOT NULL,
  paid_now INTEGER NOT NULL DEFAULT 0,
  note TEXT
);
CREATE TABLE IF NOT EXISTS purchase_items (
  id INTEGER PRIMARY KEY,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id),
  variant_id INTEGER NOT NULL REFERENCES variants(id),
  qty INTEGER NOT NULL,
  unit_cost INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS supplier_payments (
  id INTEGER PRIMARY KEY,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  pay_date TEXT NOT NULL,
  amount INTEGER NOT NULL,
  note TEXT
);
CREATE TABLE IF NOT EXISTS customers (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT,
  id_card TEXT,
  address TEXT,
  guarantor_name TEXT,
  guarantor_phone TEXT
);
CREATE TABLE IF NOT EXISTS sales (
  id INTEGER PRIMARY KEY,
  customer_id INTEGER REFERENCES customers(id),
  sale_date TEXT NOT NULL,
  sale_type TEXT NOT NULL CHECK (sale_type IN ('cash','installment')),
  cash_total INTEGER NOT NULL,
  cost_total INTEGER NOT NULL,
  advance INTEGER NOT NULL DEFAULT 0,
  principal INTEGER NOT NULL DEFAULT 0,
  interest INTEGER NOT NULL DEFAULT 0,
  total_to_pay INTEGER NOT NULL,
  months INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sale_items (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  variant_id INTEGER NOT NULL REFERENCES variants(id),
  product_name TEXT NOT NULL,
  variant_name TEXT NOT NULL,
  unit TEXT NOT NULL,
  qty INTEGER NOT NULL,
  unit_price INTEGER NOT NULL,
  unit_cost INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS installments (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  no INTEGER NOT NULL,
  due_date TEXT NOT NULL,
  due INTEGER NOT NULL,
  paid INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL CHECK (status IN ('open','closed'))
);
CREATE TABLE IF NOT EXISTS receipts (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER REFERENCES sales(id),
  kind TEXT NOT NULL CHECK (kind IN ('cash_sale','advance','installment','payoff','refund','expense_refund')),
  amount INTEGER NOT NULL,
  receipt_date TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profit_entries (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  entry_date TEXT NOT NULL,
  amount INTEGER NOT NULL,
  reason TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sale_events (
  id INTEGER PRIMARY KEY,
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  event_date TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY,
  expense_date TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT,
  amount INTEGER NOT NULL,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_receipts_date ON receipts(receipt_date);
CREATE INDEX IF NOT EXISTS idx_receipts_sale ON receipts(sale_id);
CREATE INDEX IF NOT EXISTS idx_profit_date ON profit_entries(entry_date);
CREATE INDEX IF NOT EXISTS idx_sales_date ON sales(sale_date);
CREATE INDEX IF NOT EXISTS idx_installments_sale ON installments(sale_id);
`;

// Money kinds that reduce the installment balance.
const APPLIED_KINDS = "('installment','payoff','refund')";

export function localToday() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class BusinessError extends Error {}

function fail(message) {
  throw new BusinessError(message);
}

function text(value, name, { required = true } = {}) {
  const v = String(value ?? '').trim();
  if (required && !v) fail(`${name} is required`);
  return v || null;
}

function whole(value, name, { min = 0 } = {}) {
  if (!Number.isSafeInteger(value)) fail(`${name} must be a whole number`);
  if (value < min) fail(`${name} must be at least ${min}`);
  return value;
}

function isoDate(value, name) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) fail(`${name} must look like 2026-12-31`);
  const [y, m, d] = value.split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) fail(`${name} is not a real date`);
  return value;
}

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(SCHEMA);
  }

  close() {
    this.db.close();
  }

  // Runs fn inside a transaction. Any error undoes everything.
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  one(sql, ...params) {
    return this.db.prepare(sql).get(...params);
  }

  run(sql, ...params) {
    return this.db.prepare(sql).run(...params);
  }

  // ---------- Categories, products, variants ----------

  addCategory(input) {
    const name = text(input.name, 'Category name');
    const exists = this.one('SELECT id FROM categories WHERE name = ?', name);
    if (exists) fail(`Category "${name}" already exists`);
    return Number(this.run('INSERT INTO categories (name) VALUES (?)', name).lastInsertRowid);
  }

  renameCategory(id, input) {
    const name = text(input.name, 'Category name');
    this.run('UPDATE categories SET name = ? WHERE id = ?', name, id);
    return true;
  }

  addProduct(input) {
    const categoryId = whole(input.categoryId, 'Category', { min: 1 });
    if (!this.one('SELECT id FROM categories WHERE id = ?', categoryId)) fail('Category not found');
    const name = text(input.name, 'Product name');
    return Number(this.run('INSERT INTO products (category_id, name) VALUES (?, ?)', categoryId, name).lastInsertRowid);
  }

  updateProduct(id, input) {
    const current = this.one('SELECT * FROM products WHERE id = ?', id);
    if (!current) fail('Product not found');
    const name = input.name !== undefined ? text(input.name, 'Product name') : current.name;
    const categoryId = input.categoryId !== undefined ? whole(input.categoryId, 'Category', { min: 1 }) : current.category_id;
    const active = input.active !== undefined ? (input.active ? 1 : 0) : current.active;
    this.run('UPDATE products SET name = ?, category_id = ?, active = ? WHERE id = ?', name, categoryId, active, id);
    return true;
  }

  addVariant(input) {
    const productId = whole(input.productId, 'Product', { min: 1 });
    if (!this.one('SELECT id FROM products WHERE id = ?', productId)) fail('Product not found');
    const name = text(input.name, 'Variety name');
    const unit = text(input.unit || 'piece', 'Unit');
    const supplierCost = whole(input.supplierCost ?? 0, 'Supplier price');
    const cashPrice = whole(input.cashPrice, 'Cash price', { min: 1 });
    const result = this.run(
      'INSERT INTO variants (product_id, name, unit, supplier_cost, cash_price) VALUES (?, ?, ?, ?, ?)',
      productId, name, unit, supplierCost, cashPrice,
    );
    return Number(result.lastInsertRowid);
  }

  updateVariant(id, input) {
    const cur = this.one('SELECT * FROM variants WHERE id = ?', id);
    if (!cur) fail('Variety not found');
    const next = {
      name: input.name !== undefined ? text(input.name, 'Variety name') : cur.name,
      unit: input.unit !== undefined ? text(input.unit, 'Unit') : cur.unit,
      supplier_cost: input.supplierCost !== undefined ? whole(input.supplierCost, 'Supplier price') : cur.supplier_cost,
      cash_price: input.cashPrice !== undefined ? whole(input.cashPrice, 'Cash price', { min: 1 }) : cur.cash_price,
      active: input.active !== undefined ? (input.active ? 1 : 0) : cur.active,
    };
    // Changing a price never changes past sales: sale lines keep their own copy.
    this.run(
      'UPDATE variants SET name = ?, unit = ?, supplier_cost = ?, cash_price = ?, active = ? WHERE id = ?',
      next.name, next.unit, next.supplier_cost, next.cash_price, next.active, id,
    );
    return true;
  }

  adjustStock(variantId, input) {
    const qty = whole(input.qty, 'Quantity');
    if (qty === 0) fail('Quantity cannot be zero');
    const reason = text(input.reason, 'Reason (for example: counted, damaged, lost)');
    const date = isoDate(input.date, 'Date');
    this.tx(() => {
      const v = this.one('SELECT stock FROM variants WHERE id = ?', variantId);
      if (!v) fail('Variety not found');
      if (v.stock + qty < 0) fail(`Stock cannot go below 0 (now ${v.stock})`);
      this.run('UPDATE variants SET stock = stock + ? WHERE id = ?', qty, variantId);
      this.run('INSERT INTO stock_moves (variant_id, qty, reason, move_date) VALUES (?, ?, ?, ?)', variantId, qty, reason, date);
    });
    return true;
  }

  catalog() {
    const categories = this.all('SELECT id, name FROM categories ORDER BY name COLLATE NOCASE');
    const products = this.all('SELECT id, category_id, name, active FROM products ORDER BY name COLLATE NOCASE');
    const variants = this.all(
      'SELECT id, product_id, name, unit, supplier_cost, cash_price, stock, active FROM variants ORDER BY name COLLATE NOCASE',
    );
    return categories.map((c) => ({
      ...c,
      products: products
        .filter((p) => p.category_id === c.id)
        .map((p) => ({ ...p, variants: variants.filter((v) => v.product_id === p.id) })),
    }));
  }

  // Simple list of sellable varieties for the sale and purchase screens.
  sellableVariants() {
    return this.all(`
      SELECT v.id, v.name AS variant_name, v.unit, v.supplier_cost, v.cash_price, v.stock,
             p.name AS product_name, c.name AS category_name
      FROM variants v
      JOIN products p ON p.id = v.product_id
      JOIN categories c ON c.id = p.category_id
      WHERE v.active = 1 AND p.active = 1
      ORDER BY c.name COLLATE NOCASE, p.name COLLATE NOCASE, v.name COLLATE NOCASE`);
  }

  // ---------- Suppliers and purchases ----------

  addSupplier(input) {
    const name = text(input.name, 'Supplier name');
    const id = this.run(
      'INSERT INTO suppliers (name, phone, address) VALUES (?, ?, ?)',
      name, text(input.phone, 'Phone', { required: false }), text(input.address, 'Address', { required: false }),
    ).lastInsertRowid;
    return Number(id);
  }

  updateSupplier(id, input) {
    const cur = this.one('SELECT * FROM suppliers WHERE id = ?', id);
    if (!cur) fail('Supplier not found');
    this.run(
      'UPDATE suppliers SET name = ?, phone = ?, address = ? WHERE id = ?',
      input.name !== undefined ? text(input.name, 'Supplier name') : cur.name,
      input.phone !== undefined ? text(input.phone, 'Phone', { required: false }) : cur.phone,
      input.address !== undefined ? text(input.address, 'Address', { required: false }) : cur.address,
      id,
    );
    return true;
  }

  supplierOwed(supplierId) {
    const bought = this.one('SELECT COALESCE(SUM(total - paid_now), 0) AS v FROM purchases WHERE supplier_id = ?', supplierId).v;
    const paid = this.one('SELECT COALESCE(SUM(amount), 0) AS v FROM supplier_payments WHERE supplier_id = ?', supplierId).v;
    return Number(bought) - Number(paid);
  }

  listSuppliers() {
    return this.all('SELECT id, name, phone, address FROM suppliers ORDER BY name COLLATE NOCASE').map((s) => ({
      ...s,
      owed: this.supplierOwed(s.id),
    }));
  }

  supplierDetail(id) {
    const supplier = this.one('SELECT * FROM suppliers WHERE id = ?', id);
    if (!supplier) fail('Supplier not found');
    const purchases = this.all(
      'SELECT id, purchase_date, total, paid_now, note FROM purchases WHERE supplier_id = ? ORDER BY purchase_date DESC, id DESC',
      id,
    );
    const payments = this.all(
      'SELECT id, pay_date, amount, note FROM supplier_payments WHERE supplier_id = ? ORDER BY pay_date DESC, id DESC',
      id,
    );
    return { ...supplier, owed: this.supplierOwed(id), purchases, payments };
  }

  // input: { supplierId?, date, paidNow, note, lines: [{ variantId, qty, unitCost }] }
  addPurchase(input) {
    const date = isoDate(input.date, 'Date');
    const lines = input.lines || [];
    if (lines.length === 0) fail('Add at least one item');
    const supplierId = input.supplierId ? whole(input.supplierId, 'Supplier', { min: 1 }) : null;
    if (supplierId && !this.one('SELECT id FROM suppliers WHERE id = ?', supplierId)) fail('Supplier not found');

    return this.tx(() => {
      let total = 0;
      const prepared = lines.map((l) => {
        const variantId = whole(l.variantId, 'Variety', { min: 1 });
        const qty = whole(l.qty, 'Quantity', { min: 1 });
        const unitCost = whole(l.unitCost, 'Supplier price', { min: 0 });
        const v = this.one('SELECT id FROM variants WHERE id = ?', variantId);
        if (!v) fail('Variety not found');
        total += qty * unitCost;
        return { variantId, qty, unitCost };
      });
      const paidNow = whole(input.paidNow ?? 0, 'Paid now');
      if (paidNow > total) fail('Paid now cannot be more than the total');
      if (paidNow > 0 && !supplierId) fail('Choose a supplier to record a payment');
      if (total > 0 && !supplierId && paidNow < total) fail('Choose a supplier to keep the amount as credit');

      const purchaseId = Number(this.run(
        'INSERT INTO purchases (supplier_id, purchase_date, total, paid_now, note) VALUES (?, ?, ?, ?, ?)',
        supplierId, date, total, paidNow, text(input.note, 'Note', { required: false }),
      ).lastInsertRowid);

      for (const l of prepared) {
        this.run(
          'INSERT INTO purchase_items (purchase_id, variant_id, qty, unit_cost) VALUES (?, ?, ?, ?)',
          purchaseId, l.variantId, l.qty, l.unitCost,
        );
        this.run('UPDATE variants SET stock = stock + ?, supplier_cost = ? WHERE id = ?', l.qty, l.unitCost, l.variantId);
        this.run(
          'INSERT INTO stock_moves (variant_id, qty, reason, ref, move_date) VALUES (?, ?, ?, ?, ?)',
          l.variantId, l.qty, 'purchase', `purchase ${purchaseId}`, date,
        );
      }
      return purchaseId;
    });
  }

  paySupplier(supplierId, input) {
    const id = whole(supplierId, 'Supplier', { min: 1 });
    if (!this.one('SELECT id FROM suppliers WHERE id = ?', id)) fail('Supplier not found');
    const amount = whole(input.amount, 'Amount', { min: 1 });
    const date = isoDate(input.date, 'Date');
    return this.tx(() => {
      const owed = this.supplierOwed(id);
      if (amount > owed) fail(`The shop owes only ${owed} to this supplier`);
      return Number(this.run(
        'INSERT INTO supplier_payments (supplier_id, pay_date, amount, note) VALUES (?, ?, ?, ?)',
        id, date, amount, text(input.note, 'Note', { required: false }),
      ).lastInsertRowid);
    });
  }

  // ---------- Customers ----------

  addCustomer(input) {
    const name = text(input.name, 'Customer name');
    return Number(this.run(
      `INSERT INTO customers (name, phone, id_card, address, guarantor_name, guarantor_phone)
       VALUES (?, ?, ?, ?, ?, ?)`,
      name,
      text(input.phone, 'Phone', { required: false }),
      text(input.idCard, 'ID card', { required: false }),
      text(input.address, 'Address', { required: false }),
      text(input.guarantorName, 'Guarantor name', { required: false }),
      text(input.guarantorPhone, 'Guarantor phone', { required: false }),
    ).lastInsertRowid);
  }

  updateCustomer(id, input) {
    const cur = this.one('SELECT * FROM customers WHERE id = ?', id);
    if (!cur) fail('Customer not found');
    const pick = (key, col, label, required = false) =>
      input[key] !== undefined ? text(input[key], label, { required }) : cur[col];
    this.run(
      `UPDATE customers SET name = ?, phone = ?, id_card = ?, address = ?, guarantor_name = ?, guarantor_phone = ?
       WHERE id = ?`,
      pick('name', 'name', 'Customer name', true),
      pick('phone', 'phone', 'Phone'),
      pick('idCard', 'id_card', 'ID card'),
      pick('address', 'address', 'Address'),
      pick('guarantorName', 'guarantor_name', 'Guarantor name'),
      pick('guarantorPhone', 'guarantor_phone', 'Guarantor phone'),
      id,
    );
    return true;
  }

  listCustomers(search = '') {
    const q = `%${String(search).trim()}%`;
    return this.all(
      `SELECT id, name, phone, id_card FROM customers
       WHERE name LIKE ? OR phone LIKE ? OR id_card LIKE ?
       ORDER BY name COLLATE NOCASE LIMIT 300`,
      q, q, q,
    );
  }

  customerDetail(id) {
    const c = this.one('SELECT * FROM customers WHERE id = ?', id);
    if (!c) fail('Customer not found');
    const sales = this.all(
      'SELECT id FROM sales WHERE customer_id = ? ORDER BY sale_date DESC, id DESC', id,
    ).map((s) => this.saleDetail(s.id));
    return { ...c, sales };
  }

  // ---------- Sales ----------

  // input: { customerId?, date, saleType: 'cash'|'installment', lines: [{variantId, qty, unitPrice}], advance?, months?, note? }
  addSale(input) {
    const date = isoDate(input.date, 'Date');
    const type = input.saleType;
    if (type !== 'cash' && type !== 'installment') fail('Sale type must be cash or installment');
    const lines = input.lines || [];
    if (lines.length === 0) fail('Add at least one item');
    const customerId = input.customerId ? whole(input.customerId, 'Customer', { min: 1 }) : null;
    if (customerId && !this.one('SELECT id FROM customers WHERE id = ?', customerId)) fail('Customer not found');
    if (type === 'installment' && !customerId) fail('Choose a customer for an installment sale');

    return this.tx(() => {
      // Check every line and total the quantity per variety (same item twice is still one stock check).
      const needed = new Map();
      let cashTotal = 0;
      let costTotal = 0;
      const prepared = lines.map((l) => {
        const variantId = whole(l.variantId, 'Variety', { min: 1 });
        const qty = whole(l.qty, 'Quantity', { min: 1 });
        const unitPrice = whole(l.unitPrice, 'Price', { min: 1 });
        const v = this.one(
          `SELECT v.*, p.name AS product_name FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ?`,
          variantId,
        );
        if (!v) fail('Variety not found');
        if (!v.active) fail(`"${v.product_name} ${v.name}" is not active`);
        needed.set(variantId, (needed.get(variantId) || 0) + qty);
        cashTotal += qty * unitPrice;
        costTotal += qty * v.supplier_cost;
        return { v, qty, unitPrice };
      });
      for (const [variantId, qty] of needed) {
        const v = this.one('SELECT stock, name FROM variants WHERE id = ?', variantId);
        if (v.stock < qty) fail(`Not enough stock for "${v.name}". Stock: ${v.stock}, wanted: ${qty}`);
      }

      const advance = type === 'installment' ? whole(input.advance ?? 0, 'Advance') : 0;
      let plan = null;
      let months = 0;
      if (type === 'installment') {
        months = whole(input.months, 'Months', { min: 1 });
        if (months > MAX_MONTHS) fail(`Months cannot be more than ${MAX_MONTHS}`);
        try {
          plan = createPlan({ cashPrice: cashTotal, advance, months, startDate: date });
        } catch (err) {
          fail(err.message);
        }
      }
      const totalToPay = type === 'cash' ? cashTotal : plan.totalToPay;
      const principal = type === 'cash' ? cashTotal : plan.principal;
      const interest = type === 'cash' ? 0 : plan.interest;
      const now = new Date().toISOString();

      const saleId = Number(this.run(
        `INSERT INTO sales (customer_id, sale_date, sale_type, cash_total, cost_total, advance, principal,
                            interest, total_to_pay, months, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        customerId, date, type, cashTotal, costTotal, advance, principal, interest, totalToPay, months,
        text(input.note, 'Note', { required: false }), now,
      ).lastInsertRowid);

      for (const l of prepared) {
        this.run(
          `INSERT INTO sale_items (sale_id, variant_id, product_name, variant_name, unit, qty, unit_price, unit_cost)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          saleId, l.v.id, l.v.product_name, l.v.name, l.v.unit, l.qty, l.unitPrice, l.v.supplier_cost,
        );
        this.run('UPDATE variants SET stock = stock - ? WHERE id = ?', l.qty, l.v.id);
        this.run(
          'INSERT INTO stock_moves (variant_id, qty, reason, ref, move_date) VALUES (?, ?, ?, ?, ?)',
          l.v.id, -l.qty, 'sale', `sale ${saleId}`, date,
        );
      }

      if (type === 'cash') {
        this.run(
          'INSERT INTO receipts (sale_id, kind, amount, receipt_date, created_at) VALUES (?, ?, ?, ?, ?)',
          saleId, 'cash_sale', cashTotal, date, now,
        );
      } else {
        plan.rows.forEach((r) => {
          this.run(
            'INSERT INTO installments (sale_id, no, due_date, due, paid, status) VALUES (?, ?, ?, ?, 0, ?)',
            saleId, r.no, r.dueDate, r.due, 'open',
          );
        });
        if (advance > 0) {
          this.run(
            'INSERT INTO receipts (sale_id, kind, amount, receipt_date, created_at) VALUES (?, ?, ?, ?, ?)',
            saleId, 'advance', advance, date, now,
          );
        }
      }

      // Profit is counted at the time of sale.
      this.run(
        'INSERT INTO profit_entries (sale_id, entry_date, amount, reason) VALUES (?, ?, ?, ?)',
        saleId, date, (type === 'cash' ? cashTotal : advance + totalToPay) - costTotal, 'sale',
      );
      return saleId;
    });
  }

  // Rebuilds the schedule object the engine expects from stored rows and sale totals.
  planOf(saleId) {
    const sale = this.one(
      'SELECT principal, total_to_pay, months FROM sales WHERE id = ?',
      saleId,
    );
    if (!sale) fail('Sale not found');
    const rows = this.all(
      'SELECT no, due_date AS dueDate, due, paid, status FROM installments WHERE sale_id = ? ORDER BY no',
      saleId,
    );
    return {
      rows,
      principal: sale.principal,
      totalToPay: sale.total_to_pay,
      months: sale.months,
    };
  }

  appliedMoney(saleId) {
    return Number(this.one(
      `SELECT COALESCE(SUM(amount), 0) AS v FROM receipts WHERE sale_id = ? AND kind IN ${APPLIED_KINDS}`,
      saleId,
    ).v);
  }

  saveRows(saleId, rows) {
    this.run('DELETE FROM installments WHERE sale_id = ?', saleId);
    for (const r of rows) {
      this.run(
        'INSERT INTO installments (sale_id, no, due_date, due, paid, status) VALUES (?, ?, ?, ?, ?, ?)',
        saleId, r.no, r.dueDate, r.due, r.paid, r.status,
      );
    }
  }

  // Full picture of one sale for the screens.
  saleDetail(saleId) {
    const s = this.one('SELECT * FROM sales WHERE id = ?', saleId);
    if (!s) fail('Sale not found');
    const customer = s.customer_id ? this.one('SELECT id, name, phone FROM customers WHERE id = ?', s.customer_id) : null;
    const items = this.all(
      'SELECT product_name, variant_name, unit, qty, unit_price, unit_cost FROM sale_items WHERE sale_id = ? ORDER BY id',
      saleId,
    );
    const receipts = this.all(
      'SELECT id, kind, amount, receipt_date, note FROM receipts WHERE sale_id = ? ORDER BY receipt_date, id',
      saleId,
    );
    const installments = this.all(
      'SELECT no, due_date AS dueDate, due, paid, status FROM installments WHERE sale_id = ? ORDER BY no',
      saleId,
    );
    const applied = this.appliedMoney(saleId);
    const balance = s.sale_type === 'installment' ? s.total_to_pay - applied : 0;
    const open = s.sale_type === 'installment' && balance > 0;
    const plan = this.planOf(saleId);
    return {
      id: s.id,
      saleDate: s.sale_date,
      saleType: s.sale_type,
      customer,
      items,
      cashTotal: s.cash_total,
      costTotal: s.cost_total,
      advance: s.advance,
      principal: s.principal,
      interest: s.interest,
      totalToPay: s.total_to_pay,
      months: s.months,
      ratePercent: RATE_PERCENT,
      note: s.note,
      receipts,
      installments,
      paidSoFar: applied,
      balance,
      status: open ? 'open' : 'closed',
      next: open ? currentInstallment(plan.rows) : null,
      payoff: open ? payoffFigures(plan, applied) : null,
      canExtend: open,
    };
  }

  // Money received for an installment (pay one month or any amount).
  receivePayment(saleId, input) {
    const amount = whole(input.amount, 'Amount', { min: 1 });
    const date = isoDate(input.date, 'Date');
    const note = text(input.note, 'Note', { required: false });
    return this.tx(() => {
      const sale = this.one('SELECT * FROM sales WHERE id = ?', saleId);
      if (!sale) fail('Sale not found');
      if (sale.sale_type !== 'installment') fail('This is a cash sale. There is nothing to pay later');
      const applied = this.appliedMoney(saleId);
      if (sale.total_to_pay - applied <= 0) fail('This sale is already fully paid');

      const { rows, refund } = applyPayment(this.planOf(saleId), amount);
      this.saveRows(saleId, rows);
      const now = new Date().toISOString();
      this.run(
        'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        saleId, 'installment', amount, date, note, now,
      );
      if (refund > 0) {
        this.run(
          'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          saleId, 'refund', -refund, date, 'Extra money paid back to customer', now,
        );
      }
      return { refund };
    });
  }

  // Customer closes the account early: 4% only for the months actually used.
  earlyPayoff(saleId, input) {
    const date = isoDate(input.date, 'Date');
    return this.tx(() => {
      const sale = this.one('SELECT * FROM sales WHERE id = ?', saleId);
      if (!sale) fail('Sale not found');
      if (sale.sale_type !== 'installment') fail('This is a cash sale');
      const applied = this.appliedMoney(saleId);
      if (sale.total_to_pay - applied <= 0) fail('This sale is already fully paid');

      const plan = this.planOf(saleId);
      const fig = payoffFigures(plan, applied);
      const rows = closeAllRows(plan);
      this.saveRows(saleId, rows);

      const now = new Date().toISOString();
      if (fig.amountDue > 0) {
        this.run(
          'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          saleId, 'payoff', fig.amountDue, date, 'Early payoff', now,
        );
      } else if (fig.amountDue < 0) {
        this.run(
          'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          saleId, 'refund', fig.amountDue, date, 'Early payoff: 4% refunded for unused months', now,
        );
      }
      const change = fig.entitledTotal - sale.total_to_pay;
      this.run(
        'UPDATE sales SET total_to_pay = ?, interest = ? WHERE id = ?',
        fig.entitledTotal, fig.entitledTotal - sale.principal, saleId,
      );
      if (change !== 0) {
        this.run(
          'INSERT INTO profit_entries (sale_id, entry_date, amount, reason) VALUES (?, ?, ?, ?)',
          saleId, date, change, 'early payoff adjustment',
        );
      }
      this.run(
        'INSERT INTO sale_events (sale_id, event_date, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)',
        saleId, date, 'early_payoff',
        `Paid off after ${fig.monthsUsed} month(s). Entitled total ${fig.entitledTotal}. Amount due ${fig.amountDue}`,
        now,
      );
      return fig;
    });
  }

  // Admin extends the time. The whole agreement is recalculated from the original
  // principal for the new number of months (simple 4% per month), then payments already
  // made are subtracted. The change in total is recorded as profit on the extension date.
  extendSale(saleId, input) {
    const extraMonths = whole(input.extraMonths, 'Extra months', { min: 1 });
    if (extraMonths > MAX_EXTEND) fail(`You can add at most ${MAX_EXTEND} months at once`);
    const date = isoDate(input.date, 'Date');
    return this.tx(() => {
      const sale = this.one('SELECT * FROM sales WHERE id = ?', saleId);
      if (!sale) fail('Sale not found');
      if (sale.sale_type !== 'installment') fail('This is a cash sale');
      if (sale.months + extraMonths > MAX_MONTHS) fail(`Total months cannot be more than ${MAX_MONTHS}`);
      const applied = this.appliedMoney(saleId);
      let result;
      try {
        result = extendPlan({
          plan: this.planOf(saleId),
          extraMonths,
          startDate: sale.sale_date,
          appliedMoney: applied,
        });
      } catch (err) {
        fail(err.message);
      }
      this.saveRows(saleId, result.rows);
      this.run(
        'UPDATE sales SET total_to_pay = ?, interest = ?, months = ? WHERE id = ?',
        result.totalToPay, result.interest, result.months, saleId,
      );
      if (result.change !== 0) {
        this.run(
          'INSERT INTO profit_entries (sale_id, entry_date, amount, reason) VALUES (?, ?, ?, ?)',
          saleId, date, result.change, 'extension recalculation',
        );
      }
      this.run(
        'INSERT INTO sale_events (sale_id, event_date, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)',
        saleId, date, 'extension',
        `Extended from ${sale.months} to ${result.months} months. Total recalculated from ${sale.principal} principal: ${sale.total_to_pay} -> ${result.totalToPay}. Paid so far ${applied}`,
        new Date().toISOString(),
      );
      return {
        months: result.months,
        totalToPay: result.totalToPay,
        change: result.change,
        balance: result.totalToPay - applied,
      };
    });
  }

  // Sales list for the sales/search screen.
  listSales({ from, to } = {}) {
    const f = from ? isoDate(from, 'From') : '0000-01-01';
    const t = to ? isoDate(to, 'To') : '9999-12-31';
    return this.all(
      `SELECT s.id, s.sale_date, s.sale_type, s.total_to_pay, s.cash_total, c.name AS customer_name
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.sale_date BETWEEN ? AND ?
       ORDER BY s.sale_date DESC, s.id DESC LIMIT 500`,
      f, t,
    );
  }

  // ---------- Due and overdue ----------

  dueList(today = localToday()) {
    const open = this.all(
      `SELECT s.id AS saleId, s.total_to_pay, s.sale_date, c.name AS customerName, c.phone AS customerPhone
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.sale_type = 'installment'`,
    );
    const items = [];
    for (const s of open) {
      const applied = this.appliedMoney(s.saleId);
      const balance = s.total_to_pay - applied;
      if (balance <= 0) continue;
      const rows = this.planOf(s.saleId).rows;
      const next = currentInstallment(rows);
      const last = rows[rows.length - 1];
      const periodEnded = last.dueDate < today && last.status === 'open';
      let status = 'upcoming';
      if (next && next.dueDate < today) status = 'overdue';
      else if (next && next.dueDate === today) status = 'due today';
      if (periodEnded) status = 'period ended';
      items.push({
        saleId: s.saleId,
        customerName: s.customerName,
        customerPhone: s.customerPhone,
        balance,
        monthNo: next ? next.no : null,
        dueDate: next ? next.dueDate : last.dueDate,
        amountDue: next ? next.amount : balance,
        status,
      });
    }
    items.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    return {
      today,
      items,
      dueToday: items.filter((i) => i.status === 'due today'),
      overdue: items.filter((i) => i.status === 'overdue' || i.status === 'period ended'),
    };
  }

  // ---------- Expenses ----------

  addExpense(input) {
    const date = isoDate(input.date, 'Date');
    const title = text(input.title, 'Expense title');
    const amount = whole(input.amount, 'Amount', { min: 1 });
    return Number(this.run(
      'INSERT INTO expenses (expense_date, title, category, amount, note) VALUES (?, ?, ?, ?, ?)',
      date, title, text(input.category, 'Category', { required: false }), amount,
      text(input.note, 'Note', { required: false }),
    ).lastInsertRowid);
  }

  listExpenses(from, to) {
    return this.all(
      'SELECT id, expense_date, title, category, amount, note FROM expenses WHERE expense_date BETWEEN ? AND ? ORDER BY expense_date DESC, id DESC',
      from, to,
    );
  }

  // ---------- Reports ----------

  // Totals for a date range (inclusive). Money snapshots (receivables, stock, supplier debt) are as of now.
  report(from, to) {
    isoDate(from, 'From');
    isoDate(to, 'To');
    const sum = (sql, ...p) => Number(this.one(sql, ...p).v);
    const salesCount = sum('SELECT COUNT(*) AS v FROM sales WHERE sale_date BETWEEN ? AND ?', from, to);
    const cashSalesValue = sum("SELECT COALESCE(SUM(cash_total),0) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND sale_type = 'cash'", from, to);
    const installmentSalesValue = sum("SELECT COALESCE(SUM(total_to_pay + advance),0) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND sale_type = 'installment'", from, to);
    const interestCharged = sum("SELECT COALESCE(SUM(interest),0) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND sale_type = 'installment'", from, to);
    const profit = sum('SELECT COALESCE(SUM(amount),0) AS v FROM profit_entries WHERE entry_date BETWEEN ? AND ?', from, to);
    const cashIn = sum('SELECT COALESCE(SUM(amount),0) AS v FROM receipts WHERE receipt_date BETWEEN ? AND ?', from, to);
    const refunds = -sum("SELECT COALESCE(SUM(amount),0) AS v FROM receipts WHERE receipt_date BETWEEN ? AND ? AND kind = 'refund'", from, to);
    const advances = sum("SELECT COALESCE(SUM(amount),0) AS v FROM receipts WHERE receipt_date BETWEEN ? AND ? AND kind = 'advance'", from, to);
    const expenses = sum('SELECT COALESCE(SUM(amount),0) AS v FROM expenses WHERE expense_date BETWEEN ? AND ?', from, to);
    const stockBoughtPaid = sum('SELECT COALESCE(SUM(paid_now),0) AS v FROM purchases WHERE purchase_date BETWEEN ? AND ?', from, to);
    const stockBoughtTotal = sum('SELECT COALESCE(SUM(total),0) AS v FROM purchases WHERE purchase_date BETWEEN ? AND ?', from, to);
    const supplierPaid = sum('SELECT COALESCE(SUM(amount),0) AS v FROM supplier_payments WHERE pay_date BETWEEN ? AND ?', from, to);

    // Receivables and stock as of now.
    const receivables = this.all(
      `SELECT s.total_to_pay - COALESCE((SELECT SUM(r.amount) FROM receipts r
          WHERE r.sale_id = s.id AND r.kind IN ${APPLIED_KINDS}), 0) AS balance
       FROM sales s WHERE s.sale_type = 'installment'`,
    ).reduce((acc, r) => acc + Math.max(0, Number(r.balance)), 0);
    const stockAtCost = sum('SELECT COALESCE(SUM(stock * supplier_cost),0) AS v FROM variants');
    const stockAtPrice = sum('SELECT COALESCE(SUM(stock * cash_price),0) AS v FROM variants');
    const supplierOwed = this.listSuppliers().reduce((acc, s) => acc + s.owed, 0);

    return {
      from,
      to,
      salesCount,
      cashSalesValue,
      installmentSalesValue,
      interestCharged,
      profit,
      cashIn,
      advances,
      refunds,
      expenses,
      stockBoughtPaid,
      stockBoughtTotal,
      supplierPaid,
      netCash: cashIn - expenses - stockBoughtPaid - supplierPaid,
      receivables,
      stockAtCost,
      stockAtPrice,
      supplierOwed,
    };
  }

  // Simple sales list for the report: what was sold in the range.
  salesInRange(from, to) {
    return this.all(
      `SELECT s.id, s.sale_date, s.sale_type, s.cash_total, s.total_to_pay, s.cost_total, c.name AS customer_name
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.sale_date BETWEEN ? AND ? ORDER BY s.sale_date, s.id`,
      from, to,
    );
  }

  // ---------- Backup ----------

  backupTo(filePath) {
    // VACUUM INTO writes a clean, consistent copy even while the database is open.
    this.db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`);
    return filePath;
  }
}
