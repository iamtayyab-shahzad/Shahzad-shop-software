// Database layer: every business action lives here.
// Each action that changes several tables runs inside one transaction,
// so a half-saved sale can never happen.
import { DatabaseSync } from 'node:sqlite';
import {
  createPlan, applyPayment, payoffFigures, closeAllRows, extendPlan, earlyFinishFigures, shortenPlan, lowestMonths,
  currentInstallment, dueByDate, rollMissed, hasMissed, addMonths, MAX_MONTHS, MAX_EXTEND, RATE_PERCENT,
} from '../shared/engine.js';
import { formatMoney } from '../shared/money.js';

export const MAX_IMAGE_BYTES = 3_000_000;

// "Rs 30,000" for messages (money is stored in minor units, 100 = 1 rupee).
function rsText(minor) {
  const s = formatMoney(minor);
  return `Rs ${s.endsWith('.00') ? s.slice(0, -3) : s}`;
}

// Phone numbers are compared without spaces, dashes or brackets, and +92 counts the
// same as 0, so "0300-1234567" and "+92 300 1234567" are the same number.
export function phoneKey(phone) {
  let digits = String(phone ?? '').replace(/[\s\-().]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  if (digits.startsWith('0092')) digits = digits.slice(2);
  if (digits.startsWith('92') && digits.length === 12) digits = `0${digits.slice(2)}`;
  return digits;
}

// Tells the picture type from the file's first bytes. Returns null if it is not a picture.
export function imageMime(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.length >= 12 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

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
-- One picture per product, kept inside the database so every backup includes it.
CREATE TABLE IF NOT EXISTS product_images (
  product_id INTEGER PRIMARY KEY REFERENCES products(id),
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  updated_at TEXT NOT NULL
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
-- Goods the shop sent back to the supplier it bought them from. amount = what the
-- supplier takes off the bill (the price the shop paid that supplier for them).
CREATE TABLE IF NOT EXISTS supplier_returns (
  id INTEGER PRIMARY KEY,
  supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
  variant_id INTEGER NOT NULL REFERENCES variants(id),
  return_date TEXT NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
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
  status TEXT NOT NULL CHECK (status IN ('open','closed')),
  received INTEGER NOT NULL DEFAULT 0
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
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) fail(`${name}: type a correct date, like 25-12-2026`);
  const [y, m, d] = value.split('-').map(Number);
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) fail(`${name} is not a real date`);
  return value;
}

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.guard = null; // set by the server: stops every change when the license is not valid
    this.inTx = false;
    this.db.exec(SCHEMA);
    // Upgrade older databases in place (no data is lost).
    const saleCols = this.all('PRAGMA table_info(sales)').map((c) => c.name);
    if (!saleCols.includes('returned_on')) this.db.exec('ALTER TABLE sales ADD COLUMN returned_on TEXT');
    // Months the commission is charged for. Empty means "same as months" (no favour months given).
    if (!saleCols.includes('charged_months')) this.db.exec('ALTER TABLE sales ADD COLUMN charged_months INTEGER');
    // Commission per month chosen at the time of sale, in hundredths of a percent (400 = 4%).
    // Empty for older sales, which all used 4%.
    if (!saleCols.includes('rate_bp')) this.db.exec('ALTER TABLE sales ADD COLUMN rate_bp INTEGER');
    // Change the admin made to the worked-out total (for example +10 for 1,240 -> 1,250).
    if (!saleCols.includes('total_adjust')) this.db.exec('ALTER TABLE sales ADD COLUMN total_adjust INTEGER NOT NULL DEFAULT 0');
    // Money the customer actually handed over in each month (paid can be less when they paid extra).
    const instCols = this.all('PRAGMA table_info(installments)').map((c) => c.name);
    if (!instCols.includes('received')) {
      this.db.exec('ALTER TABLE installments ADD COLUMN received INTEGER NOT NULL DEFAULT 0');
      this.db.exec('UPDATE installments SET received = paid');
    }
    // moved = money of a missed month that was moved to the next month;
    // carried = money from missed months sitting in this month, not paid yet.
    if (!instCols.includes('moved')) this.db.exec('ALTER TABLE installments ADD COLUMN moved INTEGER NOT NULL DEFAULT 0');
    if (!instCols.includes('carried')) this.db.exec('ALTER TABLE installments ADD COLUMN carried INTEGER NOT NULL DEFAULT 0');
    // Deleted products and categories that have old records are only marked, never removed,
    // so old sales and supplier records keep their names.
    for (const t of ['products', 'categories']) {
      const cols = this.all(`PRAGMA table_info(${t})`).map((c) => c.name);
      if (!cols.includes('deleted')) this.db.exec(`ALTER TABLE ${t} ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0`);
    }
  }

  close() {
    this.db.close();
  }

  // Runs fn inside a transaction. Any error undoes everything.
  tx(fn) {
    if (this.guard) this.guard();
    this.db.exec('BEGIN IMMEDIATE');
    this.inTx = true;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.inTx = false;
    }
  }

  all(sql, ...params) {
    return this.db.prepare(sql).all(...params);
  }

  one(sql, ...params) {
    return this.db.prepare(sql).get(...params);
  }

  run(sql, ...params) {
    if (this.guard && !this.inTx) this.guard();
    return this.db.prepare(sql).run(...params);
  }

  // ---------- Categories, products, variants ----------

  addCategory(input) {
    const name = text(input.name, 'Category name');
    const exists = this.one('SELECT id, deleted FROM categories WHERE name = ?', name);
    if (exists && exists.deleted) {
      this.run('UPDATE categories SET deleted = 0 WHERE id = ?', exists.id);
      return exists.id;
    }
    if (exists) fail(`Category "${name}" already exists`);
    return Number(this.run('INSERT INTO categories (name) VALUES (?)', name).lastInsertRowid);
  }

  renameCategory(id, input) {
    const name = text(input.name, 'Category name');
    if (!this.one('SELECT id FROM categories WHERE id = ?', id)) fail('Category not found');
    const clash = this.one('SELECT id, deleted FROM categories WHERE name = ? AND id != ?', name, id);
    if (clash && !clash.deleted) fail(`Category "${name}" already exists`);
    // A deleted category with that name only keeps old records: give it another name.
    if (clash) this.run('UPDATE categories SET name = ? WHERE id = ?', `${name} (deleted ${clash.id})`, clash.id);
    this.run('UPDATE categories SET name = ? WHERE id = ?', name, id);
    return true;
  }

  // Only an empty category can be deleted, so no product is ever lost.
  deleteCategory(id) {
    const cat = this.one('SELECT name FROM categories WHERE id = ?', id);
    if (!cat) fail('Category not found');
    const n = this.one('SELECT COUNT(*) AS n FROM products WHERE category_id = ? AND deleted = 0', id).n;
    if (n > 0) fail(`Cannot delete "${cat.name}": it has ${n} product(s). Move or delete them first.`);
    const old = this.one('SELECT COUNT(*) AS n FROM products WHERE category_id = ?', id).n;
    if (old > 0) this.run('UPDATE categories SET deleted = 1 WHERE id = ?', id);
    else this.run('DELETE FROM categories WHERE id = ?', id);
    return true;
  }

  addProduct(input) {
    const categoryId = whole(input.categoryId, 'Category', { min: 1 });
    if (!this.one('SELECT id FROM categories WHERE id = ? AND deleted = 0', categoryId)) fail('Category not found');
    const name = text(input.name, 'Product name');
    return Number(this.run('INSERT INTO products (category_id, name) VALUES (?, ?)', categoryId, name).lastInsertRowid);
  }

  updateProduct(id, input) {
    const current = this.one('SELECT * FROM products WHERE id = ?', id);
    if (!current) fail('Product not found');
    const name = input.name !== undefined ? text(input.name, 'Product name') : current.name;
    const categoryId = input.categoryId !== undefined ? whole(input.categoryId, 'Category', { min: 1 }) : current.category_id;
    if (!this.one('SELECT id FROM categories WHERE id = ? AND deleted = 0', categoryId)) fail('Category not found');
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

  // Delete a product. Not allowed while any of it is still in the shop. A product with old
  // sales or stock entries is only marked deleted (so those records keep their names);
  // one that was never bought or sold is removed completely.
  deleteProduct(id) {
    return this.tx(() => {
      const p = this.one('SELECT id, name FROM products WHERE id = ? AND deleted = 0', id);
      if (!p) fail('Product not found');
      const stock = Number(this.one('SELECT COALESCE(SUM(stock), 0) AS n FROM variants WHERE product_id = ?', id).n);
      if (stock > 0) {
        fail(`Cannot delete "${p.name}": ${stock} still in the shop. Sell them, or fix or delete its stock entries in "Bought from" first.`);
      }
      const used = this.one(
        `SELECT 1 AS x FROM sale_items si JOIN variants v ON v.id = si.variant_id WHERE v.product_id = ?
         UNION SELECT 1 FROM purchase_items pi JOIN variants v ON v.id = pi.variant_id WHERE v.product_id = ? LIMIT 1`,
        id, id,
      );
      if (used) {
        this.run('UPDATE products SET deleted = 1, active = 0 WHERE id = ?', id);
        this.run('UPDATE variants SET active = 0 WHERE product_id = ?', id);
      } else {
        this.run('DELETE FROM stock_moves WHERE variant_id IN (SELECT id FROM variants WHERE product_id = ?)', id);
        this.run('DELETE FROM variants WHERE product_id = ?', id);
        this.run('DELETE FROM product_images WHERE product_id = ?', id);
        this.run('DELETE FROM products WHERE id = ?', id);
      }
      return true;
    });
  }

  // ---------- Product pictures ----------
  // data: the picture bytes (Buffer). Only JPEG, PNG and WebP are accepted, checked by
  // the file's first bytes (not by its name), and at most MAX_IMAGE_BYTES.
  setProductImage(productId, data) {
    if (!this.one('SELECT id FROM products WHERE id = ?', productId)) fail('Product not found');
    if (!Buffer.isBuffer(data) || data.length === 0) fail('No picture was sent');
    if (data.length > MAX_IMAGE_BYTES) fail(`Picture is too big (more than ${MAX_IMAGE_BYTES / 1e6} MB)`);
    const mime = imageMime(data);
    if (!mime) fail('This file is not a picture. Use a JPG, PNG or WebP picture');
    this.run(
      `INSERT INTO product_images (product_id, mime, data, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(product_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at`,
      productId, mime, data, new Date().toISOString(),
    );
    return true;
  }

  removeProductImage(productId) {
    this.run('DELETE FROM product_images WHERE product_id = ?', productId);
    return true;
  }

  productImage(productId) {
    const row = this.one('SELECT mime, data FROM product_images WHERE product_id = ?', productId);
    return row ? { mime: row.mime, data: Buffer.from(row.data) } : null;
  }

  catalog() {
    const categories = this.all('SELECT id, name FROM categories WHERE deleted = 0 ORDER BY name COLLATE NOCASE');
    const products = this.all(
      `SELECT p.id, p.category_id, p.name, p.active, i.updated_at AS image_version
       FROM products p LEFT JOIN product_images i ON i.product_id = p.id
       WHERE p.deleted = 0
       ORDER BY p.name COLLATE NOCASE`,
    );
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
             p.name AS product_name, c.name AS category_name,
             p.id AS product_id, i.updated_at AS image_version
      FROM variants v
      JOIN products p ON p.id = v.product_id
      JOIN categories c ON c.id = p.category_id
      LEFT JOIN product_images i ON i.product_id = p.id
      WHERE v.active = 1 AND p.active = 1 AND p.deleted = 0
      ORDER BY c.name COLLATE NOCASE, p.name COLLATE NOCASE, v.name COLLATE NOCASE`);
  }

  // ---------- Suppliers and purchases ----------

  // A supplier phone is required, must look like a phone number, and no two suppliers
  // may share one (names may be the same). exceptId: the supplier being edited.
  supplierPhone(value, exceptId = 0) {
    const phone = text(value, 'Phone number');
    const key = phoneKey(phone);
    if (!/^\d{7,15}$/.test(key)) fail('Phone number: type only numbers, for example 0300-1234567');
    const same = this.all('SELECT id, name, phone FROM suppliers WHERE active = 1 AND id != ?', exceptId)
      .find((s) => phoneKey(s.phone) === key);
    if (same) fail(`Supplier "${same.name}" already has the phone number ${same.phone}`);
    return phone;
  }

  addSupplier(input) {
    const name = text(input.name, 'Supplier name');
    const phone = this.supplierPhone(input.phone);
    return Number(this.run('INSERT INTO suppliers (name, phone) VALUES (?, ?)', name, phone).lastInsertRowid);
  }

  updateSupplier(id, input) {
    const cur = this.one('SELECT * FROM suppliers WHERE id = ? AND active = 1', id);
    if (!cur) fail('Supplier not found');
    this.run(
      'UPDATE suppliers SET name = ?, phone = ? WHERE id = ?',
      input.name !== undefined ? text(input.name, 'Supplier name') : cur.name,
      input.phone !== undefined ? this.supplierPhone(input.phone, id) : cur.phone,
      id,
    );
    return true;
  }

  // A supplier the shop still owes money to cannot be deleted. One with old purchases or
  // payments is only hidden, so past records and reports stay correct.
  deleteSupplier(id) {
    return this.tx(() => {
      const cur = this.one('SELECT * FROM suppliers WHERE id = ? AND active = 1', id);
      if (!cur) fail('Supplier not found');
      const owed = this.supplierOwed(id);
      if (owed > 0) fail(`Cannot delete ${cur.name}: the shop still has to pay ${rsText(owed)}. Pay it first, then delete.`);
      const used = this.one('SELECT id FROM purchases WHERE supplier_id = ? UNION SELECT id FROM supplier_payments WHERE supplier_id = ? UNION SELECT id FROM supplier_returns WHERE supplier_id = ? LIMIT 1', id, id, id);
      if (used) this.run('UPDATE suppliers SET active = 0 WHERE id = ?', id);
      else this.run('DELETE FROM suppliers WHERE id = ?', id);
      return true;
    });
  }

  supplierOwed(supplierId) {
    const bought = this.one('SELECT COALESCE(SUM(total - paid_now), 0) AS v FROM purchases WHERE supplier_id = ?', supplierId).v;
    const paid = this.one('SELECT COALESCE(SUM(amount), 0) AS v FROM supplier_payments WHERE supplier_id = ?', supplierId).v;
    const returned = this.one('SELECT COALESCE(SUM(amount), 0) AS v FROM supplier_returns WHERE supplier_id = ?', supplierId).v;
    return Number(bought) - Number(paid) - Number(returned);
  }

  listSuppliers() {
    return this.all('SELECT id, name, phone FROM suppliers WHERE active = 1 ORDER BY name COLLATE NOCASE').map((s) => ({
      ...s,
      owed: this.supplierOwed(s.id),
    }));
  }

  supplierDetail(id) {
    const supplier = this.one('SELECT * FROM suppliers WHERE id = ?', id);
    if (!supplier) fail('Supplier not found');
    const purchases = this.all(
      `SELECT pu.id, pu.purchase_date, pu.total, pu.paid_now, pu.note,
         (SELECT GROUP_CONCAT(p.name || ' - ' || v.name || ' x' || pi.qty, ', ')
            FROM purchase_items pi JOIN variants v ON v.id = pi.variant_id JOIN products p ON p.id = v.product_id
           WHERE pi.purchase_id = pu.id) AS items
       FROM purchases pu WHERE pu.supplier_id = ? ORDER BY pu.purchase_date DESC, pu.id DESC`,
      id,
    );
    const payments = this.all(
      'SELECT id, pay_date, amount, note FROM supplier_payments WHERE supplier_id = ? ORDER BY pay_date DESC, id DESC',
      id,
    );
    const returns = this.all(
      `SELECT r.id, r.return_date, r.qty, r.amount, r.note, p.name || ' - ' || v.name AS label
       FROM supplier_returns r JOIN variants v ON v.id = r.variant_id JOIN products p ON p.id = v.product_id
       WHERE r.supplier_id = ? ORDER BY r.return_date DESC, r.id DESC`,
      id,
    );
    return { ...supplier, owed: this.supplierOwed(id), purchases, payments, returns, returnable: this.returnableTo(id) };
  }

  // ----- Sending goods back to a supplier -----
  // Only goods bought from THIS supplier, and only as many as are in the shop now and
  // were not already sent back. The supplier takes off the price the shop paid him
  // (his average price if he sold it more than once at different prices).
  returnableTo(supplierId) {
    return this.all(
      `SELECT v.id AS variantId, p.name || ' - ' || v.name AS label, v.unit, v.stock AS inShop,
         b.qty AS bought, b.cost AS boughtCost,
         COALESCE((SELECT SUM(r.qty) FROM supplier_returns r WHERE r.supplier_id = ? AND r.variant_id = v.id), 0) AS returnedQty,
         COALESCE((SELECT SUM(r.amount) FROM supplier_returns r WHERE r.supplier_id = ? AND r.variant_id = v.id), 0) AS returnedCost
       FROM (SELECT pi.variant_id, SUM(pi.qty) AS qty, SUM(pi.qty * pi.unit_cost) AS cost
               FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
              WHERE pu.supplier_id = ? GROUP BY pi.variant_id) b
       JOIN variants v ON v.id = b.variant_id JOIN products p ON p.id = v.product_id
       ORDER BY p.name COLLATE NOCASE, v.name COLLATE NOCASE`,
      supplierId, supplierId, supplierId,
    ).map((r) => {
      const left = Math.max(0, Number(r.bought) - Number(r.returnedQty));
      const costLeft = Math.max(0, Number(r.boughtCost) - Number(r.returnedCost));
      return {
        variantId: r.variantId,
        label: r.label,
        unit: r.unit,
        bought: Number(r.bought),
        returned: Number(r.returnedQty),
        inShop: Number(r.inShop),
        canReturn: Math.min(left, Number(r.inShop)),
        // Price for one = what is still owed for the pieces not sent back, shared evenly.
        priceForOne: left > 0 ? Math.round(costLeft / left) : 0,
        left,
        costLeft,
      };
    });
  }

  // input: { variantId, qty, date, note }
  returnToSupplier(supplierId, input) {
    const id = whole(supplierId, 'Supplier', { min: 1 });
    const variantId = whole(input.variantId, 'Item', { min: 1 });
    const qty = whole(input.qty, 'How many', { min: 1 });
    const date = isoDate(input.date, 'Date');
    const note = text(input.note, 'Note', { required: false });
    return this.tx(() => {
      if (!this.one('SELECT id FROM suppliers WHERE id = ?', id)) fail('Supplier not found');
      const r = this.returnableTo(id).find((x) => x.variantId === variantId);
      if (!r) fail('This item was not bought from this supplier');
      if (r.canReturn === 0) {
        fail(r.inShop === 0 ? `No ${r.label} is in the shop now` : `All ${r.label} bought from this supplier were already sent back`);
      }
      if (qty > r.canReturn) fail(`You can send back at most ${r.canReturn} of ${r.label}`);
      // Exact money: sending back all that is left takes off exactly what is left.
      const amount = qty === r.left ? r.costLeft : Math.round((r.costLeft * qty) / r.left);

      const owedBefore = this.supplierOwed(id);
      const returnId = Number(this.run(
        'INSERT INTO supplier_returns (supplier_id, variant_id, return_date, qty, amount, note) VALUES (?, ?, ?, ?, ?, ?)',
        id, variantId, date, qty, amount, note,
      ).lastInsertRowid);
      this.changeStockValue(variantId, -qty, -amount);
      this.run(
        'INSERT INTO stock_moves (variant_id, qty, reason, ref, move_date) VALUES (?, ?, ?, ?, ?)',
        variantId, -qty, 'returned to supplier', `supplier return ${returnId}`, date,
      );
      // If the shop has now paid this supplier more than it owes, he gives that money back.
      let moneyBack = 0;
      const owed = this.supplierOwed(id);
      if (owed < 0) {
        moneyBack = -owed;
        this.run(
          'INSERT INTO supplier_payments (supplier_id, pay_date, amount, note) VALUES (?, ?, ?, ?)',
          id, date, -moneyBack, `Money back from supplier for goods sent back (${r.label} x${qty})`,
        );
      }
      return { id: returnId, amount, moneyBack, offBill: amount - moneyBack, owedBefore, owed: this.supplierOwed(id) };
    });
  }

  // Undo a return typed by mistake: the goods come back into the shop and the bill goes back up.
  deleteSupplierReturn(returnId) {
    return this.tx(() => {
      const r = this.one('SELECT * FROM supplier_returns WHERE id = ?', returnId);
      if (!r) fail('Return not found');
      this.run('DELETE FROM supplier_returns WHERE id = ?', returnId);
      this.changeStockValue(r.variant_id, r.qty, r.amount);
      this.run(
        'INSERT INTO stock_moves (variant_id, qty, reason, ref, move_date) VALUES (?, ?, ?, ?, ?)',
        r.variant_id, r.qty, 'supplier return undone', `supplier return ${returnId}`, localToday(),
      );
      return { owed: this.supplierOwed(r.supplier_id) };
    });
  }

  // Add or take away goods and their bought value; the average supplier price follows.
  changeStockValue(variantId, qtyChange, valueChange) {
    const v = this.one('SELECT stock, supplier_cost FROM variants WHERE id = ?', variantId);
    const newStock = v.stock + qtyChange;
    if (newStock < 0) fail('Not enough of this item in the shop');
    let avg = v.supplier_cost;
    if (newStock > 0) avg = Math.round(Math.max(0, v.stock * v.supplier_cost + valueChange) / newStock);
    this.run('UPDATE variants SET stock = ?, supplier_cost = ? WHERE id = ?', newStock, avg, variantId);
  }

  // Every time stock of this product was bought: date, supplier, type, quantity, price.
  productPurchases(productId) {
    return this.all(
      `SELECT pi.id AS item_id, pu.id AS purchase_id, pu.purchase_date, pu.supplier_id, s.name AS supplier_name, s.phone AS supplier_phone,
         v.name AS variant_name, pi.qty, pi.unit_cost, pi.qty * pi.unit_cost AS amount
       FROM purchase_items pi
       JOIN purchases pu ON pu.id = pi.purchase_id
       JOIN variants v ON v.id = pi.variant_id
       LEFT JOIN suppliers s ON s.id = pu.supplier_id
       WHERE v.product_id = ?
       ORDER BY pu.purchase_date DESC, pu.id DESC`,
      productId,
    );
  }

  // input: { supplierId?, date, paidNow, note, lines: [{ variantId, qty, unitCost }] }
  addPurchase(input) {
    const date = isoDate(input.date, 'Date');
    const lines = input.lines || [];
    if (lines.length === 0) fail('Add at least one item');
    // Every stock entry must name its supplier, so the cost and the money owed are always known.
    if (!input.supplierId) fail('Choose the supplier you bought this stock from');
    const supplierId = whole(input.supplierId, 'Supplier', { min: 1 });
    if (!this.one('SELECT id FROM suppliers WHERE id = ? AND active = 1', supplierId)) fail('Supplier not found');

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

      const purchaseId = Number(this.run(
        'INSERT INTO purchases (supplier_id, purchase_date, total, paid_now, note) VALUES (?, ?, ?, ?, ?)',
        supplierId, date, total, paidNow, text(input.note, 'Note', { required: false }),
      ).lastInsertRowid);

      for (const l of prepared) {
        this.run(
          'INSERT INTO purchase_items (purchase_id, variant_id, qty, unit_cost) VALUES (?, ?, ?, ?)',
          purchaseId, l.variantId, l.qty, l.unitCost,
        );
        // Supplier price becomes the AVERAGE cost of the items in stock: old items at their
        // old cost plus the new items at this supplier's cost. Sales and stock value use it.
        const cur = this.one('SELECT stock, supplier_cost FROM variants WHERE id = ?', l.variantId);
        const have = Math.max(0, cur.stock);
        const avg = have === 0 ? l.unitCost
          : Math.round((have * cur.supplier_cost + l.qty * l.unitCost) / (have + l.qty));
        this.run('UPDATE variants SET stock = stock + ?, supplier_cost = ? WHERE id = ?', l.qty, avg, l.variantId);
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
      if (amount > owed) fail(`The shop owes only ${rsText(owed)} to this supplier`);
      return Number(this.run(
        'INSERT INTO supplier_payments (supplier_id, pay_date, amount, note) VALUES (?, ?, ?, ?)',
        id, date, amount, text(input.note, 'Note', { required: false }),
      ).lastInsertRowid);
    });
  }

  // ----- Fixing a stock entry that was typed wrongly -----
  // The admin can change how many, the supplier price for one, and the date, or delete the
  // entry. Stock and the average supplier price change with it, and so does what the shop
  // owes the supplier. Money already paid is never lost:
  //  - if the entry now costs LESS than was paid on it, the extra counts as paid towards this
  //    supplier's other bills;
  //  - if the shop has then paid the supplier more than it owes in total, the app records that
  //    the supplier gave that money back (cash comes back into the shop).
  // input: { qty, unitCost, date }
  updatePurchaseItem(itemId, input, today = localToday()) {
    return this.tx(() => {
      const item = this.one('SELECT * FROM purchase_items WHERE id = ?', itemId);
      if (!item) fail('Stock entry not found');
      const pu = this.one('SELECT * FROM purchases WHERE id = ?', item.purchase_id);
      const qty = input.qty !== undefined ? whole(input.qty, 'How many', { min: 1 }) : item.qty;
      const unitCost = input.unitCost !== undefined ? whole(input.unitCost, 'Supplier price for one') : item.unit_cost;
      const date = input.date !== undefined ? isoDate(input.date, 'Date') : pu.purchase_date;
      if (qty === item.qty && unitCost === item.unit_cost && date === pu.purchase_date) fail('Nothing was changed.');
      this.moveItemStock(item, qty, unitCost, today);
      this.run('UPDATE purchase_items SET qty = ?, unit_cost = ? WHERE id = ?', qty, unitCost, itemId);
      if (date !== pu.purchase_date) {
        this.run('UPDATE purchases SET purchase_date = ? WHERE id = ?', date, pu.id);
        this.run("UPDATE stock_moves SET move_date = ? WHERE ref = ? AND reason = 'purchase'", date, `purchase ${pu.id}`);
      }
      return this.afterPurchaseChange(pu.id, today);
    });
  }

  deletePurchaseItem(itemId, today = localToday()) {
    return this.tx(() => {
      const item = this.one('SELECT * FROM purchase_items WHERE id = ?', itemId);
      if (!item) fail('Stock entry not found');
      this.moveItemStock(item, 0, item.unit_cost, today);
      this.run('DELETE FROM purchase_items WHERE id = ?', itemId);
      return this.afterPurchaseChange(item.purchase_id, today);
    });
  }

  // Change stock and the average supplier price when an entry's quantity or price changes.
  moveItemStock(item, newQty, newCost, today) {
    const v = this.one(
      `SELECT v.stock, v.supplier_cost, p.name || ' - ' || v.name AS label
       FROM variants v JOIN products p ON p.id = v.product_id WHERE v.id = ?`,
      item.variant_id,
    );
    const change = newQty - item.qty;
    const newStock = v.stock + change;
    if (newStock < 0) {
      const sold = item.qty - v.stock;
      fail(newQty === 0
        ? `Cannot delete: only ${v.stock} of ${v.label} are in the shop now (the rest were sold). You can lower this entry to ${sold} or more.`
        : `Only ${v.stock} of ${v.label} are in the shop now (the rest were sold). The lowest you can set this entry to is ${sold}.`);
    }
    // Value of the goods in stock: take out this entry as it was, put it back as it is now.
    const value = v.stock * v.supplier_cost - item.qty * item.unit_cost + newQty * newCost;
    let avg = v.supplier_cost;
    if (newStock > 0) avg = Math.round(Math.max(0, value) / newStock);
    else if (newQty > 0) avg = newCost;
    this.run('UPDATE variants SET stock = ?, supplier_cost = ? WHERE id = ?', newStock, avg, item.variant_id);
    if (change !== 0) {
      this.run(
        'INSERT INTO stock_moves (variant_id, qty, reason, ref, move_date) VALUES (?, ?, ?, ?, ?)',
        item.variant_id, change, newQty === 0 ? 'stock entry deleted' : 'stock entry changed', `purchase ${item.purchase_id}`, today,
      );
    }
  }

  // After an entry changed: work out the new total, keep money already paid, and settle
  // with the supplier if the shop has now paid more than it owes.
  afterPurchaseChange(purchaseId, today) {
    const pu = this.one('SELECT * FROM purchases WHERE id = ?', purchaseId);
    const left = this.one('SELECT COUNT(*) AS n, COALESCE(SUM(qty * unit_cost), 0) AS total FROM purchase_items WHERE purchase_id = ?', purchaseId);
    const total = Number(left.total);
    const extraPaid = Math.max(0, pu.paid_now - total);
    if (extraPaid > 0) {
      // Money paid on this entry that is more than it now costs: keep it as paid to this supplier.
      this.run(
        'INSERT INTO supplier_payments (supplier_id, pay_date, amount, note) VALUES (?, ?, ?, ?)',
        pu.supplier_id, pu.purchase_date, extraPaid, `Paid with stock entry of ${pu.purchase_date} (entry changed later)`,
      );
    }
    if (Number(left.n) === 0) this.run('DELETE FROM purchases WHERE id = ?', purchaseId);
    else this.run('UPDATE purchases SET total = ?, paid_now = ? WHERE id = ?', total, Math.min(pu.paid_now, total), purchaseId);

    let moneyBack = 0;
    if (pu.supplier_id) {
      const owed = this.supplierOwed(pu.supplier_id);
      if (owed < 0) {
        moneyBack = -owed;
        this.run(
          'INSERT INTO supplier_payments (supplier_id, pay_date, amount, note) VALUES (?, ?, ?, ?)',
          pu.supplier_id, today, -moneyBack, `Money back from supplier: ${rsText(moneyBack)} (stock entry changed)`,
        );
      }
    }
    // movedToOtherBills: extra paid on this entry that now counts towards this supplier's other bills.
    return { total, moneyBack, movedToOtherBills: Math.max(0, extraPaid - moneyBack), owed: pu.supplier_id ? this.supplierOwed(pu.supplier_id) : 0 };
  }

  // ---------- Customers ----------

  // No duplicate customers: the phone number is required and no two customers may share
  // it, and an ID card number (when typed) may belong to one customer only. Names may repeat.
  // exceptId: the customer being edited.
  customerKeys(phoneValue, idCardValue, exceptId = 0) {
    const phone = text(phoneValue, 'Phone number');
    const key = phoneKey(phone);
    if (!/^\d{7,15}$/.test(key)) fail('Phone number: type only numbers, for example 0300-1234567');
    const idCard = text(idCardValue, 'ID card', { required: false });
    const cardKey = idCard ? idCard.replace(/\D/g, '') : '';
    for (const c of this.all('SELECT id, name, phone, id_card FROM customers WHERE id != ?', exceptId)) {
      if (phoneKey(c.phone) === key) fail(`Customer "${c.name}" already has the phone number ${c.phone}. Open that customer instead.`);
      if (cardKey && c.id_card && c.id_card.replace(/\D/g, '') === cardKey) {
        fail(`Customer "${c.name}" already has the ID card number ${c.id_card}. Open that customer instead.`);
      }
    }
    return { phone, idCard };
  }

  addCustomer(input) {
    const name = text(input.name, 'Customer name');
    const { phone, idCard } = this.customerKeys(input.phone, input.idCard);
    return Number(this.run(
      `INSERT INTO customers (name, phone, id_card, address, guarantor_name, guarantor_phone)
       VALUES (?, ?, ?, ?, ?, ?)`,
      name,
      phone,
      idCard,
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
    const keys = this.customerKeys(
      input.phone !== undefined ? input.phone : cur.phone,
      input.idCard !== undefined ? input.idCard : cur.id_card,
      id,
    );
    this.run(
      `UPDATE customers SET name = ?, phone = ?, id_card = ?, address = ?, guarantor_name = ?, guarantor_phone = ?
       WHERE id = ?`,
      pick('name', 'name', 'Customer name', true),
      keys.phone,
      keys.idCard,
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

  // Customers screen: each customer with what they owe, whether they are late, and their next payment.
  // (The New Sale customer search keeps using listCustomers.)
  customersOverview(search = '', today = localToday()) {
    const list = this.listCustomers(search);
    const due = this.dueList(today).items;
    const counts = new Map(this.all(
      `SELECT customer_id AS id, COUNT(*) AS n FROM sales WHERE customer_id IS NOT NULL GROUP BY customer_id`,
    ).map((r) => [r.id, r.n]));
    const out = list.map((c) => {
      const mine = due.filter((d) => d.customerId === c.id);
      const owes = mine.reduce((a, d) => a + d.balance, 0);
      const lateItems = mine.filter((d) => d.status === 'overdue' || d.status === 'period ended');
      const lateAmount = lateItems.reduce((a, d) => a + d.amountDue, 0);
      const lateMonths = lateItems.reduce((a, d) => Math.max(a, d.lateMonths), 0);
      const next = mine.slice().sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0] || null;
      const sales = counts.get(c.id) || 0;
      let status = 'no sales';
      if (lateItems.length) status = 'late';
      else if (owes > 0) status = 'running';
      else if (sales > 0) status = 'all paid';
      return {
        ...c, sales, owes, lateAmount, lateMonths, status,
        nextDate: next ? next.dueDate : null,
        nextAmount: next ? next.amountDue : 0,
      };
    });
    const rank = { late: 0, running: 1, 'all paid': 2, 'no sales': 3 };
    out.sort((a, b) => rank[a.status] - rank[b.status]);
    return out;
  }

  customerDetail(id, today = localToday()) {
    const c = this.one('SELECT * FROM customers WHERE id = ?', id);
    if (!c) fail('Customer not found');
    const sales = this.all(
      'SELECT id FROM sales WHERE customer_id = ? ORDER BY sale_date DESC, id DESC', id,
    ).map((s) => this.saleDetail(s.id));
    // Every payment this customer made (and money given back), all sales together.
    const payments = this.all(
      `SELECT r.id, r.sale_id AS saleId, r.kind, r.amount, r.receipt_date AS date, r.note
       FROM receipts r JOIN sales s ON s.id = r.sale_id
       WHERE s.customer_id = ? ORDER BY r.receipt_date DESC, r.id DESC`, id,
    );
    // Last money paid towards installments (cash sales are not counted here).
    const lastIn = payments.find((p) => p.amount > 0 && ['advance', 'installment', 'payoff'].includes(p.kind));
    const keptOnReturn = (saleId) => payments.filter((p) => p.saleId === saleId).reduce((a, p) => a + p.amount, 0);
    const late = this.dueList(today).items.filter(
      (d) => d.customerId === c.id && (d.status === 'overdue' || d.status === 'period ended'),
    );
    const summary = {
      // A returned sale counts only the money the shop kept from it.
      totalBought: sales.reduce((a, s) => a + (s.status === 'returned' ? keptOnReturn(s.id)
        : (s.saleType === 'cash' ? s.cashTotal : s.totalToPay + (s.advance || 0))), 0),
      totalPaid: payments.reduce((a, p) => a + p.amount, 0),
      owes: sales.filter((s) => s.saleType === 'installment').reduce((a, s) => a + Math.max(0, s.balance), 0),
      lateAmount: late.reduce((a, d) => a + d.amountDue, 0),
      lateMonths: late.reduce((a, d) => Math.max(a, d.lateMonths), 0),
      lastPaidDate: lastIn ? lastIn.date : null,
      lastPaidAmount: lastIn ? lastIn.amount : 0,
    };
    return { ...c, sales, payments, summary };
  }

  // ---------- Sales ----------

  // input: { customerId?, date, saleType: 'cash'|'installment', lines: [{variantId, qty, unitPrice}],
  //          advance?, months?, ratePercent? (default 4), totalToPay? (typed total, optional), note? }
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

      // A cash sale's total can be changed by hand (a different price for this customer).
      if (type === 'cash' && input.totalPrice !== undefined && input.totalPrice !== null && input.totalPrice !== '') {
        cashTotal = whole(input.totalPrice, 'Total price', { min: 1 });
      }
      // The price can be lowered, but never below what the goods cost from the supplier.
      if (cashTotal < costTotal) {
        fail(`Price cannot be less than the supplier price (Rs ${(costTotal / 100).toLocaleString('en-PK')})`);
      }

      const advance = type === 'installment' ? whole(input.advance ?? 0, 'Advance') : 0;
      let plan = null;
      let months = 0;
      if (type === 'installment') {
        months = whole(input.months, 'Months', { min: 1 });
        if (months > MAX_MONTHS) fail(`Months cannot be more than ${MAX_MONTHS}`);
        try {
          const typed = input.totalToPay === undefined || input.totalToPay === null || input.totalToPay === ''
            ? undefined : whole(input.totalToPay, 'Total to pay', { min: 1 });
          plan = createPlan({
            cashPrice: cashTotal, advance, months, startDate: date,
            ratePercent: input.ratePercent ?? RATE_PERCENT, totalToPay: typed,
          });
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
                            interest, total_to_pay, months, rate_bp, total_adjust, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        customerId, date, type, cashTotal, costTotal, advance, principal, interest, totalToPay, months,
        type === 'cash' ? null : plan.rateBp, type === 'cash' ? 0 : plan.adjustment,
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
      'SELECT principal, total_to_pay, months, charged_months, rate_bp, total_adjust FROM sales WHERE id = ?',
      saleId,
    );
    if (!sale) fail('Sale not found');
    const rows = this.all(
      'SELECT no, due_date AS dueDate, due, paid, status, moved, carried FROM installments WHERE sale_id = ? ORDER BY no',
      saleId,
    );
    return {
      rows,
      principal: sale.principal,
      totalToPay: sale.total_to_pay,
      months: sale.months,
      chargedMonths: sale.charged_months ?? sale.months,
      rateBp: sale.rate_bp ?? RATE_PERCENT * 100,
      adjustment: sale.total_adjust || 0,
    };
  }

  appliedMoney(saleId) {
    return Number(this.one(
      `SELECT COALESCE(SUM(amount), 0) AS v FROM receipts WHERE sale_id = ? AND kind IN ${APPLIED_KINDS}`,
      saleId,
    ).v);
  }

  // Saves the month rows. `receivedNow` = { monthNo, amount }: money handed over now, kept
  // on the month it was paid in. Money received earlier stays with its month.
  saveRows(saleId, rows, receivedNow = null) {
    const before = new Map(this.all('SELECT no, received FROM installments WHERE sale_id = ?', saleId)
      .map((x) => [x.no, x.received]));
    this.run('DELETE FROM installments WHERE sale_id = ?', saleId);
    const lastNo = rows.length ? rows[rows.length - 1].no : 0;
    // A removed month never has money on it, but if it ever did, keep it on the last month.
    let orphan = 0;
    for (const [no, got] of before) if (no > lastNo) orphan += got;
    for (const r of rows) {
      let received = before.get(r.no) || 0;
      if (receivedNow && receivedNow.monthNo === r.no) received += receivedNow.amount;
      if (r.no === lastNo) received += orphan;
      this.run(
        'INSERT INTO installments (sale_id, no, due_date, due, paid, status, received, moved, carried) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        saleId, r.no, r.dueDate, r.due, r.paid, r.status, received, r.moved || 0, r.carried || 0,
      );
    }
  }

  // Moves the money of months not paid on time to the next month, as of `date`, and saves it.
  // Called before every payment or change, so the months are right on that date.
  rollSale(saleId, date) {
    const plan = this.planOf(saleId);
    if (hasMissed(plan.rows, date)) this.saveRows(saleId, rollMissed(plan.rows, date));
  }

  // The month a payment made now counts in: the first month not yet paid (else the last one).
  currentMonthNo(plan) {
    const open = plan.rows.find((r) => r.status === 'open');
    return open ? open.no : plan.rows[plan.rows.length - 1].no;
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
    const today = localToday();
    // Shown as of today: months not paid on time are already moved to the next month.
    const received = new Map(this.all('SELECT no, received FROM installments WHERE sale_id = ?', saleId)
      .map((x) => [x.no, x.received]));
    const applied = this.appliedMoney(saleId);
    const returned = Boolean(s.returned_on);
    const balance = s.sale_type === 'installment' && !returned ? s.total_to_pay - applied : 0;
    const open = s.sale_type === 'installment' && balance > 0;
    const plan = this.planOf(saleId);
    if (open) plan.rows = rollMissed(plan.rows, today);
    const installments = plan.rows.map((r) => ({ ...r, received: received.get(r.no) || 0 }));
    const moneyPaid = Number(this.one(
      'SELECT COALESCE(SUM(amount), 0) AS v FROM receipts WHERE sale_id = ?', saleId,
    ).v);
    // Profit of this sale, the same number the reports use. It changes with more time,
    // fewer months, an early finish or a return.
    const profitTotal = Number(this.one(
      'SELECT COALESCE(SUM(amount), 0) AS v FROM profit_entries WHERE sale_id = ?', saleId,
    ).v);
    // Profit already in hand: every rupee the customer pays carries the same share of profit.
    // Example: total money 2,976 with profit 976 -> each 100 paid brings 32.80 of profit.
    const customerPays = s.sale_type === 'installment' ? s.advance + s.total_to_pay : s.cash_total;
    let profitEarned = 0;
    if (returned) profitEarned = profitTotal; // money kept on a return is already in hand
    else if (customerPays > 0) {
      profitEarned = Math.round((profitTotal * Math.min(moneyPaid, customerPays)) / customerPays);
    }
    return {
      profitTotal,
      profitEarned,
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
      // Months the commission is charged for (less than months when free months were given as a favour).
      chargedMonths: s.charged_months ?? s.months,
      lowestMonths: s.sale_type === 'installment' && s.months ? lowestMonths(plan) : null,
      // Commission % per month chosen for this sale, and the change the admin made to the total.
      ratePercent: s.sale_type === 'installment' ? (s.rate_bp ?? RATE_PERCENT * 100) / 100 : null,
      totalAdjust: s.total_adjust || 0,
      note: s.note,
      receipts,
      installments,
      paidSoFar: applied,
      balance,
      status: returned ? 'returned' : open ? 'open' : 'closed',
      returnedOn: s.returned_on,
      // All money the customer has paid for this sale (advance + installments, minus refunds).
      // This is what is paid back if the item is returned.
      moneyPaid,
      canReturn: !returned,
      next: open ? currentInstallment(plan.rows) : null,
      lateNow: open ? dueByDate(plan.rows, today) : { months: 0, amount: 0 },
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
      if (date < sale.sale_date) fail(`Date cannot be before the sale date (${sale.sale_date})`);
      if (sale.returned_on) fail('This sale was returned. Nothing more can be paid or changed');
      if (sale.sale_type !== 'installment') fail('This is a cash sale. There is nothing to pay later');
      const applied = this.appliedMoney(saleId);
      if (sale.total_to_pay - applied <= 0) fail('This sale is already fully paid');

      this.rollSale(saleId, date);
      const plan = this.planOf(saleId);
      const { rows, refund } = applyPayment(plan, amount);
      this.saveRows(saleId, rows, { monthNo: this.currentMonthNo(plan), amount });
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

      // Finished before the last month? Then the commission is charged only for the months used.
      const early = earlyFinishFigures(plan, rows, applied + amount - refund);
      if (!early) return { refund, earlyFinish: null };
      this.run(
        'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        saleId, 'refund', -early.refund, date,
        `Finished early in ${early.monthsUsed} month(s): commission refunded for unused months`, now,
      );
      this.run(
        'UPDATE sales SET total_to_pay = ?, interest = ?, charged_months = ? WHERE id = ?',
        early.entitledTotal, early.entitledTotal - sale.principal, Math.min(early.monthsUsed, plan.chargedMonths), saleId,
      );
      this.run(
        'INSERT INTO profit_entries (sale_id, entry_date, amount, reason) VALUES (?, ?, ?, ?)',
        saleId, date, early.entitledTotal - sale.total_to_pay, 'early finish adjustment',
      );
      this.run(
        'INSERT INTO sale_events (sale_id, event_date, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)',
        saleId, date, 'early_finish',
        `Finished in ${early.monthsUsed} month(s). Entitled total ${early.entitledTotal}. Refunded ${early.refund}`,
        now,
      );
      return { refund: refund + early.refund, earlyFinish: early };
    });
  }

  // Customer returns the item(s). Rule: the shop pays back ALL money the customer
  // has paid for this sale (advance, installments, cash price). The items go back
  // into stock, anything still owed is cancelled, and the profit of the sale is removed.
  returnSale(saleId, input) {
    const date = isoDate(input.date, 'Date');
    const note = text(input.note, 'Reason', { required: false });
    return this.tx(() => {
      const sale = this.one('SELECT * FROM sales WHERE id = ?', saleId);
      if (!sale) fail('Sale not found');
      if (date < sale.sale_date) fail(`Date cannot be before the sale date (${sale.sale_date})`);
      if (sale.returned_on) fail('This sale was already returned');

      const paid = Number(this.one(
        'SELECT COALESCE(SUM(amount), 0) AS v FROM receipts WHERE sale_id = ?', saleId,
      ).v);
      // The admin chooses how much to give back: from 0 up to all the customer paid.
      // Whatever the shop keeps is profit of this sale (the item itself is back in stock).
      const refund = input.refund === undefined || input.refund === null || input.refund === ''
        ? paid : whole(input.refund, 'Money to give back');
      if (refund > paid) fail(`Money to give back cannot be more than the customer paid (${rsText(paid)})`);
      const kept = paid - refund;
      const now = new Date().toISOString();
      if (refund > 0) {
        this.run(
          'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          saleId, 'refund', -refund, date,
          `Item returned: ${kept === 0 ? 'all money paid back' : `paid back ${rsText(refund)}, shop kept ${rsText(kept)}`}${note ? ` (${note})` : ''}`, now,
        );
      }

      const items = this.all('SELECT variant_id, qty FROM sale_items WHERE sale_id = ?', saleId);
      for (const it of items) {
        this.run('UPDATE variants SET stock = stock + ? WHERE id = ?', it.qty, it.variant_id);
        this.run(
          'INSERT INTO stock_moves (variant_id, qty, reason, ref, move_date) VALUES (?, ?, ?, ?, ?)',
          it.variant_id, it.qty, 'return', `sale ${saleId}`, date,
        );
      }

      // Nothing more is owed: close every open month as it stands.
      if (sale.sale_type === 'installment') this.saveRows(saleId, closeAllRows(this.planOf(saleId)));

      const profitSoFar = Number(this.one(
        'SELECT COALESCE(SUM(amount), 0) AS v FROM profit_entries WHERE sale_id = ?', saleId,
      ).v);
      // The sale's profit becomes the money the shop kept (0 when all is paid back).
      if (kept - profitSoFar !== 0) {
        this.run(
          'INSERT INTO profit_entries (sale_id, entry_date, amount, reason) VALUES (?, ?, ?, ?)',
          saleId, date, kept - profitSoFar, kept > 0 ? 'item returned, shop kept part of the money' : 'item returned',
        );
      }
      this.run('UPDATE sales SET returned_on = ? WHERE id = ?', date, saleId);
      this.run(
        'INSERT INTO sale_events (sale_id, event_date, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)',
        saleId, date, 'return', `Returned. Paid back ${refund}, kept ${kept}. ${note || ''}`.trim(), now,
      );
      return { refunded: refund, kept, itemsBack: items.reduce((a, i) => a + i.qty, 0) };
    });
  }

  // Customer closes the account early: commission only for the months actually used.
  earlyPayoff(saleId, input) {
    const date = isoDate(input.date, 'Date');
    return this.tx(() => {
      const sale = this.one('SELECT * FROM sales WHERE id = ?', saleId);
      if (!sale) fail('Sale not found');
      if (date < sale.sale_date) fail(`Date cannot be before the sale date (${sale.sale_date})`);
      if (sale.returned_on) fail('This sale was returned. Nothing more can be paid or changed');
      if (sale.sale_type !== 'installment') fail('This is a cash sale');
      const applied = this.appliedMoney(saleId);
      if (sale.total_to_pay - applied <= 0) fail('This sale is already fully paid');

      this.rollSale(saleId, date);
      const plan = this.planOf(saleId);
      const fig = payoffFigures(plan, applied);
      const rows = closeAllRows(plan);
      this.saveRows(saleId, rows, fig.amountDue > 0 ? { monthNo: this.currentMonthNo(plan), amount: fig.amountDue } : null);

      const now = new Date().toISOString();
      if (fig.amountDue > 0) {
        this.run(
          'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          saleId, 'payoff', fig.amountDue, date, 'Early payoff', now,
        );
      } else if (fig.amountDue < 0) {
        this.run(
          'INSERT INTO receipts (sale_id, kind, amount, receipt_date, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          saleId, 'refund', fig.amountDue, date, 'Early payoff: commission refunded for unused months', now,
        );
      }
      const change = fig.entitledTotal - sale.total_to_pay;
      this.run(
        'UPDATE sales SET total_to_pay = ?, interest = ?, charged_months = ? WHERE id = ?',
        fig.entitledTotal, fig.entitledTotal - sale.principal, Math.min(fig.monthsUsed, plan.chargedMonths), saleId,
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

  // Admin extends the time and chooses:
  //  withCharge true  (default): the sale's commission % of the original principal for each extra month.
  //  withCharge false (favour):  more months, same total, no extra charge.
  // Payments already made are subtracted. Any change in total is recorded as profit
  // on the extension date.
  extendSale(saleId, input) {
    const extraMonths = whole(input.extraMonths, 'Extra months', { min: 1 });
    if (extraMonths > MAX_EXTEND) fail(`You can add at most ${MAX_EXTEND} months at once`);
    if (input.withCharge !== undefined && typeof input.withCharge !== 'boolean') {
      fail('Choose: with the commission or no extra charge');
    }
    const withCharge = input.withCharge !== false;
    const date = isoDate(input.date, 'Date');
    return this.tx(() => {
      const sale = this.one('SELECT * FROM sales WHERE id = ?', saleId);
      if (!sale) fail('Sale not found');
      if (date < sale.sale_date) fail(`Date cannot be before the sale date (${sale.sale_date})`);
      if (sale.returned_on) fail('This sale was returned. Nothing more can be paid or changed');
      if (sale.sale_type !== 'installment') fail('This is a cash sale');
      if (sale.months + extraMonths > MAX_MONTHS) fail(`Total months cannot be more than ${MAX_MONTHS}`);
      const applied = this.appliedMoney(saleId);
      if (sale.total_to_pay - applied > 0) this.rollSale(saleId, date);
      let result;
      try {
        result = extendPlan({
          plan: this.planOf(saleId),
          extraMonths,
          startDate: sale.sale_date,
          appliedMoney: applied,
          withCharge,
        });
      } catch (err) {
        fail(err.message);
      }
      this.saveRows(saleId, result.rows);
      this.run(
        'UPDATE sales SET total_to_pay = ?, interest = ?, months = ?, charged_months = ? WHERE id = ?',
        result.totalToPay, result.interest, result.months, result.chargedMonths, saleId,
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
        withCharge
          ? `Extended from ${sale.months} to ${result.months} months with ${(sale.rate_bp ?? RATE_PERCENT * 100) / 100}%. Total recalculated from ${sale.principal} principal: ${sale.total_to_pay} -> ${result.totalToPay}. Paid so far ${applied}`
          : `Extended from ${sale.months} to ${result.months} months as a favour (no extra charge). Total stays ${result.totalToPay}. Paid so far ${applied}`,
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

  // Customer wants to finish in fewer months: the total is recalculated with the sale's commission for
  // the new number of months only. Payments already made are subtracted.
  // The lower total is recorded as a profit change on this date.
  shortenSale(saleId, input) {
    const fewerMonths = whole(input.fewerMonths, 'Fewer months', { min: 1 });
    const date = isoDate(input.date, 'Date');
    return this.tx(() => {
      const sale = this.one('SELECT * FROM sales WHERE id = ?', saleId);
      if (!sale) fail('Sale not found');
      if (date < sale.sale_date) fail(`Date cannot be before the sale date (${sale.sale_date})`);
      if (sale.returned_on) fail('This sale was returned. Nothing more can be paid or changed');
      if (sale.sale_type !== 'installment') fail('This is a cash sale');
      const applied = this.appliedMoney(saleId);
      if (sale.total_to_pay - applied > 0) this.rollSale(saleId, date);
      let result;
      try {
        result = shortenPlan({ plan: this.planOf(saleId), fewerMonths, appliedMoney: applied });
      } catch (err) {
        fail(err.message);
      }
      this.saveRows(saleId, result.rows);
      this.run(
        'UPDATE sales SET total_to_pay = ?, interest = ?, months = ?, charged_months = ? WHERE id = ?',
        result.totalToPay, result.interest, result.months, result.chargedMonths, saleId,
      );
      if (result.change !== 0) {
        this.run(
          'INSERT INTO profit_entries (sale_id, entry_date, amount, reason) VALUES (?, ?, ?, ?)',
          saleId, date, result.change, 'months reduced',
        );
      }
      this.run(
        'INSERT INTO sale_events (sale_id, event_date, kind, detail, created_at) VALUES (?, ?, ?, ?, ?)',
        saleId, date, 'shorten',
        `Months reduced from ${sale.months} to ${result.months}. Total recalculated from ${sale.principal} principal: ${sale.total_to_pay} -> ${result.totalToPay}. Paid so far ${applied}`,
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
  // Sales list. status: running | completed | both (installments), cash, returned, all.
  // q: search by customer name, phone, sale number or item name.
  listSales({ from, to, status = 'all', q = '' } = {}) {
    const f = from ? isoDate(from, 'From') : '0000-01-01';
    const t = to ? isoDate(to, 'To') : '9999-12-31';
    const rows = this.all(
      `SELECT s.id, s.sale_date, s.sale_type, s.total_to_pay, s.cash_total, s.returned_on,
              c.name AS customer_name, c.phone AS customer_phone,
              (SELECT group_concat(si.product_name || ' - ' || si.variant_name, ', ')
                 FROM sale_items si WHERE si.sale_id = s.id) AS items,
              (SELECT COALESCE(SUM(r.amount), 0) FROM receipts r
                 WHERE r.sale_id = s.id AND r.kind IN ${APPLIED_KINDS}) AS applied
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.sale_date BETWEEN ? AND ?
       ORDER BY s.sale_date DESC, s.id DESC`,
      f, t,
    );
    const wanted = {
      running: ['running'], completed: ['completed'], both: ['running', 'completed'],
      cash: ['cash'], returned: ['returned'],
    }[status];
    const words = String(q || '').trim().toLowerCase().replace(/^#/, '');
    const out = [];
    for (const r of rows) {
      const balance = r.sale_type === 'installment' ? Math.max(0, r.total_to_pay - Number(r.applied)) : 0;
      let st;
      if (r.returned_on) st = 'returned';
      else if (r.sale_type === 'cash') st = 'cash';
      else st = balance > 0 ? 'running' : 'completed';
      if (wanted && !wanted.includes(st)) continue;
      if (words) {
        const text = [r.customer_name || 'walk-in', r.customer_phone || '', r.items || ''].join(' ').toLowerCase();
        if (String(r.id) !== words && !text.includes(words)) continue;
      }
      out.push({
        id: r.id, sale_date: r.sale_date, sale_type: r.sale_type, total_to_pay: r.total_to_pay,
        cash_total: r.cash_total, returned_on: r.returned_on, customer_name: r.customer_name,
        customer_phone: r.customer_phone, items: r.items || '', status: st,
        paid: r.sale_type === 'installment' ? Number(r.applied) : r.cash_total, balance,
      });
      if (out.length >= 1000) break;
    }
    return out;
  }

  // ---------- Due and overdue ----------

  dueList(today = localToday()) {
    const open = this.all(
      `SELECT s.id AS saleId, s.customer_id AS customerId, s.total_to_pay, s.sale_date, c.name AS customerName, c.phone AS customerPhone
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.sale_type = 'installment' AND s.returned_on IS NULL`,
    );
    const items = [];
    for (const s of open) {
      const applied = this.appliedMoney(s.saleId);
      const balance = s.total_to_pay - applied;
      if (balance <= 0) continue;
      // As of `today`: months not paid on time are already moved to the next month.
      const rows = rollMissed(this.planOf(s.saleId).rows, today);
      const next = currentInstallment(rows);
      const late = dueByDate(rows, today);
      const last = rows[rows.length - 1];
      const periodEnded = last.dueDate < today && last.status === 'open';
      let status = 'upcoming';
      if (late.missed > 0 || (next && next.dueDate < today)) status = 'overdue';
      else if (next && next.dueDate === today) status = 'due today';
      if (periodEnded) status = 'period ended';
      items.push({
        saleId: s.saleId,
        customerId: s.customerId,
        customerName: s.customerName,
        customerPhone: s.customerPhone,
        balance,
        monthNo: next ? next.no : null,
        // For a late customer: the date of the first month not paid on time.
        dueDate: status === 'overdue' && late.since ? late.since : (next ? next.dueDate : last.dueDate),
        // Money that should be paid now: every open month due today or earlier.
        // For a sale that is not late yet, it is just the next month.
        amountDue: late.months > 0 ? late.amount : (next ? next.amount : balance),
        lateMonths: late.months,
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

  readExpense(input) {
    return [
      isoDate(input.date, 'Date'),
      text(input.title, 'What for'),
      text(input.category, 'Category', { required: false }),
      whole(input.amount, 'Amount', { min: 1 }),
      text(input.note, 'Note', { required: false }),
    ];
  }

  addExpense(input) {
    return Number(this.run(
      'INSERT INTO expenses (expense_date, title, category, amount, note) VALUES (?, ?, ?, ?, ?)',
      ...this.readExpense(input),
    ).lastInsertRowid);
  }

  updateExpense(id, input) {
    if (!this.one('SELECT id FROM expenses WHERE id = ?', id)) fail('Expense not found');
    this.run(
      'UPDATE expenses SET expense_date = ?, title = ?, category = ?, amount = ?, note = ? WHERE id = ?',
      ...this.readExpense(input), id,
    );
    return true;
  }

  deleteExpense(id) {
    if (!this.run('DELETE FROM expenses WHERE id = ?', id).changes) fail('Expense not found');
    return true;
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
    // Returned sales are not counted as sales (the item came back and the money was given back).
    const salesCount = sum('SELECT COUNT(*) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND returned_on IS NULL', from, to);
    const returnedCount = sum('SELECT COUNT(*) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND returned_on IS NOT NULL', from, to);
    const cashSalesValue = sum("SELECT COALESCE(SUM(cash_total),0) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND sale_type = 'cash' AND returned_on IS NULL", from, to);
    const installmentSalesValue = sum("SELECT COALESCE(SUM(total_to_pay + advance),0) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND sale_type = 'installment' AND returned_on IS NULL", from, to);
    const interestCharged = sum("SELECT COALESCE(SUM(interest),0) AS v FROM sales WHERE sale_date BETWEEN ? AND ? AND sale_type = 'installment' AND returned_on IS NULL", from, to);
    // Profit belongs to the day the sale was made. Later changes (item returned, more time,
    // fewer months, early finish) change the profit of that sale day, not the day of the change.
    const profit = sum(
      `SELECT COALESCE(SUM(p.amount),0) AS v FROM profit_entries p JOIN sales s ON s.id = p.sale_id
       WHERE s.sale_date BETWEEN ? AND ?`, from, to,
    );
    const cashIn = sum('SELECT COALESCE(SUM(amount),0) AS v FROM receipts WHERE receipt_date BETWEEN ? AND ?', from, to);
    const refunds = -sum("SELECT COALESCE(SUM(amount),0) AS v FROM receipts WHERE receipt_date BETWEEN ? AND ? AND kind = 'refund'", from, to);
    const advances = sum("SELECT COALESCE(SUM(amount),0) AS v FROM receipts WHERE receipt_date BETWEEN ? AND ? AND kind = 'advance'", from, to);
    const expenses = sum('SELECT COALESCE(SUM(amount),0) AS v FROM expenses WHERE expense_date BETWEEN ? AND ?', from, to);
    const stockBoughtPaid = sum('SELECT COALESCE(SUM(paid_now),0) AS v FROM purchases WHERE purchase_date BETWEEN ? AND ?', from, to);
    const stockBoughtTotal = sum('SELECT COALESCE(SUM(total),0) AS v FROM purchases WHERE purchase_date BETWEEN ? AND ?', from, to);
    const supplierPaid = sum('SELECT COALESCE(SUM(amount),0) AS v FROM supplier_payments WHERE pay_date BETWEEN ? AND ?', from, to);
    const supplierReturns = sum('SELECT COALESCE(SUM(amount),0) AS v FROM supplier_returns WHERE return_date BETWEEN ? AND ?', from, to);

    // Receivables and stock as of now.
    const receivables = this.all(
      `SELECT s.total_to_pay - COALESCE((SELECT SUM(r.amount) FROM receipts r
          WHERE r.sale_id = s.id AND r.kind IN ${APPLIED_KINDS}), 0) AS balance
       FROM sales s WHERE s.sale_type = 'installment' AND s.returned_on IS NULL`,
    ).reduce((acc, r) => acc + Math.max(0, Number(r.balance)), 0);
    const stockAtCost = sum('SELECT COALESCE(SUM(stock * supplier_cost),0) AS v FROM variants');
    const stockAtPrice = sum('SELECT COALESCE(SUM(stock * cash_price),0) AS v FROM variants');
    const stockUnits = sum('SELECT COALESCE(SUM(stock),0) AS v FROM variants WHERE stock > 0');
    const supplierOwed = this.listSuppliers().reduce((acc, s) => acc + s.owed, 0);

    return {
      from,
      to,
      salesCount,
      returnedCount,
      cashSalesValue,
      installmentSalesValue,
      interestCharged,
      profit,
      // Profit after expenses: what the shop really earned in these dates.
      netProfit: profit - expenses,
      cashIn,
      advances,
      refunds,
      expenses,
      stockBoughtPaid,
      stockBoughtTotal,
      supplierPaid,
      supplierReturns,
      netCash: cashIn - expenses - stockBoughtPaid - supplierPaid,
      receivables,
      stockAtCost,
      stockAtPrice,
      stockUnits,
      supplierOwed,
    };
  }

  // Simple sales list for the report: what was sold in the range.
  salesInRange(from, to) {
    return this.all(
      `SELECT s.id, s.sale_date, s.sale_type, s.cash_total, s.total_to_pay, s.cost_total, s.returned_on, c.name AS customer_name,
         (SELECT COALESCE(SUM(p.amount), 0) FROM profit_entries p WHERE p.sale_id = s.id) AS profit
       FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
       WHERE s.sale_date BETWEEN ? AND ? ORDER BY s.sale_date, s.id`,
      from, to,
    );
  }

  // ---------- Backup ----------

  // How many rows this program has added, changed or removed since it started.
  changeCount() {
    return this.one('SELECT total_changes() AS n').n;
  }

  backupTo(filePath) {
    // VACUUM INTO writes a clean, consistent copy even while the database is open.
    this.db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`);
    return filePath;
  }
}
