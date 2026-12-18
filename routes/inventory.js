// Inventory & procurement routes, mounted at /api/inventory.
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, HttpError, parseId, parseDate, optionalDate, oneOf, optionalText, requireText, todayLocal, round2,
} from '../lib/http.js';
import { debitWallet } from '../lib/ledger.js';

const MOVEMENT_REASONS = ['manual', 'sale', 'return', 'adjustment'];

function nonNegative(v, field, { integer = false } = {}) {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0 || (integer && !Number.isInteger(n))) {
    throw new HttpError(400, `${field} must be ${integer ? 'a whole number' : 'a number'} of zero or more`);
  }
  return integer ? n : round2(n);
}

export function createInventoryRouter({ pool, requireAuth }) {
  const router = express.Router();
  router.use(requireAuth);

  async function checkSupplier(userId, supplierId, conn = pool) {
    if (!supplierId) return null;
    const id = parseId(supplierId, 'supplier_id');
    const [rows] = await conn.query('SELECT id FROM suppliers WHERE id = ? AND user_id = ?', [id, userId]);
    if (!rows.length) throw new HttpError(400, 'Supplier not found');
    return id;
  }

  // ---------------- Suppliers ----------------

  function readSupplier(b) {
    return {
      name: requireText(b.name, 'Supplier name', 160),
      contact_person: optionalText(b.contact_person, 120),
      email: optionalText(b.email, 160),
      phone: optionalText(b.phone, 40),
      address: optionalText(b.address),
      gst_number: optionalText(b.gst_number, 40),
      payment_terms: optionalText(b.payment_terms, 120),
      status: b.status ? oneOf(b.status, ['active', 'inactive'], 'status') : 'active',
      notes: optionalText(b.notes),
    };
  }
  const SUPPLIER_COLS = ['name', 'contact_person', 'email', 'phone', 'address', 'gst_number', 'payment_terms', 'status', 'notes'];

  router.get('/suppliers', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT s.*, (SELECT COUNT(*) FROM products p WHERE p.supplier_id = s.id) AS product_count
       FROM suppliers s WHERE s.user_id = ? ORDER BY s.created_at DESC, s.id DESC`, [req.user.id]);
    res.json({ success: true, suppliers: rows });
  }));

  router.post('/suppliers', asyncHandler(async (req, res) => {
    const s = readSupplier(req.body);
    const [r] = await pool.query(
      `INSERT INTO suppliers (user_id, ${SUPPLIER_COLS.join(', ')}) VALUES (?, ${SUPPLIER_COLS.map(() => '?').join(', ')})`,
      [req.user.id, ...SUPPLIER_COLS.map((c) => s[c])]);
    res.status(201).json({ success: true, supplier_id: r.insertId });
  }));

  router.put('/suppliers/:id', asyncHandler(async (req, res) => {
    const s = readSupplier(req.body);
    const [r] = await pool.query(
      `UPDATE suppliers SET ${SUPPLIER_COLS.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND user_id = ?`,
      [...SUPPLIER_COLS.map((c) => s[c]), parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Supplier not found');
    res.json({ success: true });
  }));

  router.delete('/suppliers/:id', asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const [[used]] = await pool.query('SELECT COUNT(*) AS n FROM purchase_orders WHERE supplier_id = ? AND user_id = ?', [id, req.user.id]);
    if (used.n > 0) throw new HttpError(400, 'Cannot delete a supplier that has purchase orders. Mark it inactive instead.');
    const [r] = await pool.query('DELETE FROM suppliers WHERE id = ? AND user_id = ?', [id, req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Supplier not found');
    res.json({ success: true });
  }));

  // ---------------- Products ----------------

  async function readProduct(userId, b) {
    return {
      sku: optionalText(b.sku, 60),
      name: requireText(b.name, 'Product name', 200),
      description: optionalText(b.description),
      category: optionalText(b.category, 80),
      unit: optionalText(b.unit, 20) || 'pcs',
      cost_price: nonNegative(b.cost_price, 'cost_price'),
      selling_price: nonNegative(b.selling_price, 'selling_price'),
      reorder_level: b.reorder_level === undefined || b.reorder_level === '' ? 10 : nonNegative(b.reorder_level, 'reorder_level', { integer: true }),
      supplier_id: await checkSupplier(userId, b.supplier_id),
      status: b.status ? oneOf(b.status, ['active', 'discontinued'], 'status') : 'active',
    };
  }
  const PRODUCT_COLS = ['sku', 'name', 'description', 'category', 'unit', 'cost_price', 'selling_price', 'reorder_level', 'supplier_id', 'status'];

  router.get('/products', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT p.*, s.name AS supplier_name, (p.quantity_in_stock <= p.reorder_level) AS is_low_stock
       FROM products p LEFT JOIN suppliers s ON p.supplier_id = s.id
       WHERE p.user_id = ? ORDER BY p.created_at DESC, p.id DESC`, [req.user.id]);
    res.json({ success: true, products: rows });
  }));

  router.post('/products', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const p = await readProduct(userId, req.body);
    const initialQty = nonNegative(req.body.quantity_in_stock, 'quantity_in_stock', { integer: true });
    const id = await withTransaction(pool, async (conn) => {
      let r;
      try {
        [r] = await conn.query(
          `INSERT INTO products (user_id, ${PRODUCT_COLS.join(', ')}, quantity_in_stock)
           VALUES (?, ${PRODUCT_COLS.map(() => '?').join(', ')}, ?)`,
          [userId, ...PRODUCT_COLS.map((c) => p[c]), initialQty]);
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') throw new HttpError(400, 'A product with this SKU already exists');
        throw err;
      }
      if (initialQty > 0) {
        await conn.query(
          `INSERT INTO stock_movements (product_id, user_id, movement_type, quantity, reference_type, notes)
           VALUES (?, ?, 'in', ?, 'manual', 'Initial stock on product creation')`, [r.insertId, userId, initialQty]);
      }
      return r.insertId;
    });
    res.status(201).json({ success: true, product_id: id });
  }));

  // quantity_in_stock is not editable here; use adjust-stock so every change is logged.
  router.put('/products/:id', asyncHandler(async (req, res) => {
    const p = await readProduct(req.user.id, req.body);
    let r;
    try {
      [r] = await pool.query(
        `UPDATE products SET ${PRODUCT_COLS.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND user_id = ?`,
        [...PRODUCT_COLS.map((c) => p[c]), parseId(req.params.id), req.user.id]);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw new HttpError(400, 'A product with this SKU already exists');
      throw err;
    }
    if (!r.affectedRows) throw new HttpError(404, 'Product not found');
    res.json({ success: true });
  }));

  router.delete('/products/:id', asyncHandler(async (req, res) => {
    const id = parseId(req.params.id);
    const [[used]] = await pool.query(
      `SELECT COUNT(*) AS n FROM purchase_order_items poi JOIN purchase_orders po ON poi.po_id = po.id
       WHERE poi.product_id = ? AND po.user_id = ?`, [id, req.user.id]);
    if (used.n > 0) throw new HttpError(400, 'Cannot delete a product used in purchase orders. Mark it discontinued instead.');
    const [r] = await pool.query('DELETE FROM products WHERE id = ? AND user_id = ?', [id, req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Product not found');
    res.json({ success: true });
  }));

  router.post('/products/:id/adjust-stock', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const id = parseId(req.params.id);
    const delta = Number(req.body.delta);
    if (!Number.isInteger(delta) || delta === 0) {
      throw new HttpError(400, 'delta must be a non-zero whole number (positive = add, negative = remove)');
    }
    const reason = req.body.reason ? oneOf(req.body.reason, MOVEMENT_REASONS, 'reason') : 'adjustment';
    const newQty = await withTransaction(pool, async (conn) => {
      const [rows] = await conn.query('SELECT quantity_in_stock FROM products WHERE id = ? AND user_id = ? FOR UPDATE', [id, userId]);
      if (!rows.length) throw new HttpError(404, 'Product not found');
      const qty = rows[0].quantity_in_stock + delta;
      if (qty < 0) throw new HttpError(400, `Stock cannot go negative (in stock: ${rows[0].quantity_in_stock})`);
      await conn.query('UPDATE products SET quantity_in_stock = ? WHERE id = ?', [qty, id]);
      await conn.query(
        `INSERT INTO stock_movements (product_id, user_id, movement_type, quantity, reference_type, notes)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [id, userId, delta > 0 ? 'in' : 'out', Math.abs(delta), reason, optionalText(req.body.notes)]);
      return qty;
    });
    res.json({ success: true, new_quantity: newQty });
  }));

  router.get('/products/:id/movements', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT sm.* FROM stock_movements sm JOIN products p ON sm.product_id = p.id
       WHERE sm.product_id = ? AND p.user_id = ? ORDER BY sm.created_at DESC, sm.id DESC LIMIT 200`,
      [parseId(req.params.id), req.user.id]);
    res.json({ success: true, movements: rows });
  }));

  // ---------------- Purchase orders ----------------

  router.get('/purchase-orders', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT po.*, s.name AS supplier_name,
         (SELECT COUNT(*) FROM purchase_order_items poi WHERE poi.po_id = po.id) AS line_items
       FROM purchase_orders po LEFT JOIN suppliers s ON po.supplier_id = s.id
       WHERE po.user_id = ? ORDER BY po.created_at DESC, po.id DESC`, [req.user.id]);
    res.json({ success: true, purchase_orders: rows });
  }));

  router.get('/purchase-orders/:id', asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT po.*, s.name AS supplier_name FROM purchase_orders po LEFT JOIN suppliers s ON po.supplier_id = s.id
       WHERE po.id = ? AND po.user_id = ?`, [parseId(req.params.id), req.user.id]);
    if (!rows.length) throw new HttpError(404, 'PO not found');
    const [items] = await pool.query(
      `SELECT poi.*, p.name AS product_name, p.sku FROM purchase_order_items poi JOIN products p ON poi.product_id = p.id
       WHERE poi.po_id = ?`, [rows[0].id]);
    res.json({ success: true, purchase_order: { ...rows[0], items } });
  }));

  router.post('/purchase-orders', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const { items } = req.body;
    if (!req.body.supplier_id) throw new HttpError(400, 'supplier_id is required');
    if (!Array.isArray(items) || items.length === 0) throw new HttpError(400, 'At least one line item is required');
    if (items.length > 200) throw new HttpError(400, 'Too many line items');
    const status = req.body.status ? oneOf(req.body.status, ['draft', 'pending_approval'], 'status') : 'pending_approval';
    const expected = optionalDate(req.body.expected_date, 'expected_date');

    const lines = items.map((it) => {
      const quantity = Number(it.quantity);
      const unitPrice = Number(it.unit_price);
      if (!Number.isInteger(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) {
        throw new HttpError(400, 'Each item needs a positive whole quantity and a positive unit_price');
      }
      return { productId: parseId(it.product_id, 'product_id'), quantity, unitPrice: round2(unitPrice) };
    });
    const total = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));

    const result = await withTransaction(pool, async (conn) => {
      const supplierId = await checkSupplier(userId, req.body.supplier_id, conn);
      const ids = [...new Set(lines.map((l) => l.productId))];
      const [owned] = await conn.query('SELECT id FROM products WHERE user_id = ? AND id IN (?)', [userId, ids]);
      if (owned.length !== ids.length) throw new HttpError(400, 'One or more products were not found');

      // Sequential per user: count existing POs (the UNIQUE key guards against races).
      const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM purchase_orders WHERE user_id = ?', [userId]);
      const poNumber = `PO-${String(n + 1).padStart(5, '0')}-${Date.now().toString(36).slice(-4).toUpperCase()}`;
      const [po] = await conn.query(
        `INSERT INTO purchase_orders (user_id, po_number, supplier_id, status, total_amount, expected_date, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [userId, poNumber, supplierId, status, total, expected, optionalText(req.body.notes)]);
      await conn.query(
        'INSERT INTO purchase_order_items (po_id, product_id, quantity, unit_price, received_qty) VALUES ?',
        [lines.map((l) => [po.insertId, l.productId, l.quantity, l.unitPrice, 0])]);
      return { purchase_order_id: po.insertId, po_number: poNumber };
    });
    res.status(201).json({ success: true, ...result, total_amount: total });
  }));

  router.put('/purchase-orders/:id/approve', asyncHandler(async (req, res) => {
    const [r] = await pool.query(
      `UPDATE purchase_orders SET status = 'approved', approved_by = ?
       WHERE id = ? AND user_id = ? AND status IN ('draft','pending_approval')`,
      [req.user.id, parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(400, 'PO not found or not approvable');
    res.json({ success: true });
  }));

  // Receiving a PO atomically: adds stock, logs movements, pays from the wallet and
  // records an 'Inventory Purchase' expense.
  router.put('/purchase-orders/:id/receive', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const id = parseId(req.params.id);
    const receivedDate = req.body.received_date ? parseDate(req.body.received_date, 'received_date') : todayLocal();
    const total = await withTransaction(pool, async (conn) => {
      const [rows] = await conn.query('SELECT * FROM purchase_orders WHERE id = ? AND user_id = ? FOR UPDATE', [id, userId]);
      if (!rows.length) throw new HttpError(404, 'PO not found');
      const po = rows[0];
      if (po.status !== 'approved') throw new HttpError(400, `PO must be approved before receiving (current: ${po.status})`);
      const [items] = await conn.query('SELECT * FROM purchase_order_items WHERE po_id = ?', [id]);
      if (!items.length) throw new HttpError(400, 'PO has no items');

      await debitWallet(conn, {
        userId, amount: Number(po.total_amount), category: 'Inventory Purchase', date: receivedDate,
        description: `Inventory Purchase via ${po.po_number}`,
      });
      for (const it of items) {
        await conn.query('UPDATE products SET quantity_in_stock = quantity_in_stock + ? WHERE id = ? AND user_id = ?',
          [it.quantity, it.product_id, userId]);
        await conn.query('UPDATE purchase_order_items SET received_qty = quantity WHERE id = ?', [it.id]);
        await conn.query(
          `INSERT INTO stock_movements (product_id, user_id, movement_type, quantity, reference_type, reference_id, notes)
           VALUES (?, ?, 'in', ?, 'purchase_order', ?, ?)`,
          [it.product_id, userId, it.quantity, id, `Received via ${po.po_number}`]);
      }
      await conn.query(`UPDATE purchase_orders SET status = 'received', received_date = ? WHERE id = ?`, [receivedDate, id]);
      return Number(po.total_amount);
    });
    res.json({ success: true, message: 'PO received, stock updated, expense recorded', total_amount: total });
  }));

  router.put('/purchase-orders/:id/cancel', asyncHandler(async (req, res) => {
    const [r] = await pool.query(
      `UPDATE purchase_orders SET status = 'cancelled'
       WHERE id = ? AND user_id = ? AND status IN ('draft','pending_approval','approved')`,
      [parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(400, 'Cannot cancel PO');
    res.json({ success: true });
  }));

  // ---------------- Stats ----------------

  router.get('/stats', asyncHandler(async (req, res) => {
    const u = req.user.id;
    const [[stats]] = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM products WHERE user_id = ?) AS total_products,
         (SELECT COUNT(*) FROM products WHERE user_id = ? AND quantity_in_stock <= reorder_level) AS low_stock_count,
         (SELECT COALESCE(SUM(quantity_in_stock * cost_price), 0) FROM products WHERE user_id = ?) AS inventory_value,
         (SELECT COUNT(*) FROM suppliers WHERE user_id = ?) AS supplier_count,
         (SELECT COUNT(*) FROM purchase_orders WHERE user_id = ? AND status = 'pending_approval') AS pending_pos,
         (SELECT COALESCE(SUM(total_amount), 0) FROM purchase_orders WHERE user_id = ? AND status = 'received'
            AND received_date >= DATE_SUB(CURDATE(), INTERVAL 30 DAY)) AS spend_30d`,
      [u, u, u, u, u, u]);
    res.json({ success: true, stats });
  }));

  return router;
}
