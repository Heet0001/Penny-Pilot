// Client management (CRM) and the business balance.
//
// Client income and expenses build up a separate business balance; they do NOT touch
// the personal wallet. "Transfer to wallet" moves money from the business balance into
// the wallet and is stored in business_transfers, so the same revenue can never be
// transferred twice (on any device).
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, HttpError, parseAmount, parseDate, parseId, oneOf, optionalText, requireText, todayLocal, round2,
} from '../lib/http.js';
import { getWalletForUpdate, creditWallet } from '../lib/ledger.js';

const CLIENT_STATUSES = ['prospect', 'active', 'inactive', 'churned'];
const INVOICE_STATUSES = ['draft', 'sent', 'paid', 'overdue'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function businessSummary(db, userId) {
  const [[t]] = await db.query(
    `SELECT
       COALESCE(SUM(CASE WHEN transaction_type = 'income'  THEN amount ELSE 0 END), 0) AS income,
       COALESCE(SUM(CASE WHEN transaction_type = 'expense' THEN amount ELSE 0 END), 0) AS expenses
     FROM client_transactions WHERE created_by = ?`, [userId]);
  const [[b]] = await db.query(
    'SELECT COALESCE(SUM(amount), 0) AS transferred FROM business_transfers WHERE user_id = ?', [userId]);
  const income = round2(t.income);
  const expenses = round2(t.expenses);
  const transferred = round2(b.transferred);
  const net = round2(income - expenses);
  return {
    revenue_collected: income,
    total_expenses: expenses,
    net_revenue: net,
    transferred_to_wallet: transferred,
    available: round2(Math.max(0, net - transferred)),
  };
}

function readClient(body) {
  const customerType = oneOf(body.customer_type, ['individual', 'business'], 'customer_type');
  const email = requireText(body.email, 'Email', 100).toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Please enter a valid email address');
  const phone = requireText(body.phone, 'Phone', 20);
  const c = {
    customer_type: customerType,
    first_name: optionalText(body.first_name, 100),
    last_name: optionalText(body.last_name, 100),
    company_name: optionalText(body.company_name, 255),
    email,
    phone,
    address: optionalText(body.address),
    city: optionalText(body.city, 100),
    state: optionalText(body.state, 100),
    postal_code: optionalText(body.postal_code, 20),
    country: optionalText(body.country, 100) || 'India',
    customer_status: body.customer_status ? oneOf(body.customer_status, CLIENT_STATUSES, 'customer_status') : 'prospect',
    credit_limit: Math.max(0, Number(body.credit_limit) || 0),
    payment_terms: optionalText(body.payment_terms, 100),
    notes: optionalText(body.notes),
  };
  if (customerType === 'business' && !c.company_name) throw new HttpError(400, 'Company name is required for business clients');
  if (customerType === 'individual' && (!c.first_name || !c.last_name)) {
    throw new HttpError(400, 'First name and last name are required for individual clients');
  }
  if (customerType === 'business') { c.first_name = null; c.last_name = null; } else { c.company_name = null; }
  return c;
}

export function createClientsRouter({ pool, requireAuth }) {
  const router = express.Router();
  router.use(['/api/clients', '/api/client-transactions', '/api/invoices', '/api/client-analytics', '/api/business'], requireAuth);

  async function ownClient(userId, clientId, conn = pool) {
    const [rows] = await conn.query('SELECT * FROM customers WHERE id = ? AND created_by = ?', [clientId, userId]);
    if (!rows.length) throw new HttpError(404, 'Client not found');
    return rows[0];
  }

  async function emailTaken(userId, email, exceptId = 0) {
    const [rows] = await pool.query(
      'SELECT id FROM customers WHERE created_by = ? AND email = ? AND id <> ?', [userId, email, exceptId]);
    return rows.length > 0;
  }

  // Sub-queries (not JOINs) so income is not multiplied by the number of invoices.
  router.get('/api/clients', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const [clients] = await pool.query(
      `SELECT c.*,
         COALESCE((SELECT SUM(amount) FROM client_transactions WHERE client_id = c.id AND transaction_type = 'income'), 0) AS revenue_collected,
         COALESCE((SELECT SUM(amount) FROM client_transactions WHERE client_id = c.id AND transaction_type = 'expense'), 0) AS total_expenses,
         (SELECT COUNT(*) FROM invoices WHERE client_id = c.id AND status IN ('draft','sent','overdue')) AS pending_invoices
       FROM customers c
       WHERE c.created_by = ?
       ORDER BY c.created_at DESC, c.id DESC`, [userId]);
    for (const c of clients) c.total_revenue = round2(c.revenue_collected - c.total_expenses);
    res.json({ success: true, clients, business: await businessSummary(pool, userId) });
  }));

  router.post('/api/clients', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const c = readClient(req.body);
    if (await emailTaken(userId, c.email)) throw new HttpError(400, 'You already have a client with this email');
    const [r] = await pool.query(
      `INSERT INTO customers (customer_type, first_name, last_name, company_name, email, phone, address, city, state,
         postal_code, country, customer_status, credit_limit, payment_terms, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [c.customer_type, c.first_name, c.last_name, c.company_name, c.email, c.phone, c.address, c.city, c.state,
        c.postal_code, c.country, c.customer_status, c.credit_limit, c.payment_terms, c.notes, userId],
    );
    res.status(201).json({ success: true, message: 'Client created successfully', client_id: r.insertId });
  }));

  router.put('/api/clients/:id', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const clientId = parseId(req.params.id);
    await ownClient(userId, clientId);
    const c = readClient(req.body);
    if (await emailTaken(userId, c.email, clientId)) throw new HttpError(400, 'You already have a client with this email');
    await pool.query(
      `UPDATE customers SET customer_type = ?, first_name = ?, last_name = ?, company_name = ?, email = ?, phone = ?,
         address = ?, city = ?, state = ?, postal_code = ?, country = ?, customer_status = ?, credit_limit = ?,
         payment_terms = ?, notes = ?
       WHERE id = ? AND created_by = ?`,
      [c.customer_type, c.first_name, c.last_name, c.company_name, c.email, c.phone, c.address, c.city, c.state,
        c.postal_code, c.country, c.customer_status, c.credit_limit, c.payment_terms, c.notes, clientId, userId],
    );
    res.json({ success: true, message: 'Client updated successfully' });
  }));

  // Deleting a client removes its invoices. Its transactions are kept (detached) so
  // the business balance — and money already transferred out of it — stays correct.
  router.delete('/api/clients/:id', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const clientId = parseId(req.params.id);
    await withTransaction(pool, async (conn) => {
      await ownClient(userId, clientId, conn);
      await conn.query('DELETE FROM invoices WHERE client_id = ?', [clientId]);
      await conn.query('UPDATE client_transactions SET client_id = NULL WHERE client_id = ?', [clientId]);
      await conn.query('DELETE FROM customers WHERE id = ? AND created_by = ?', [clientId, userId]);
    });
    res.json({ success: true, message: 'Client deleted successfully' });
  }));

  router.post('/api/client-transactions', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const clientId = parseId(req.body.client_id, 'client_id');
    const type = oneOf(req.body.transaction_type, ['income', 'expense'], 'transaction_type');
    const amount = parseAmount(req.body.amount);
    const description = requireText(req.body.description, 'Description', 1000);
    const date = parseDate(req.body.transaction_date, 'transaction_date');
    await ownClient(userId, clientId);
    const [r] = await pool.query(
      `INSERT INTO client_transactions (client_id, transaction_type, amount, description, transaction_date, created_by)
       VALUES (?, ?, ?, ?, ?, ?)`, [clientId, type, amount, description, date, userId]);
    res.status(201).json({
      success: true, message: 'Transaction created successfully', transaction_id: r.insertId,
      business: await businessSummary(pool, userId),
    });
  }));

  router.get('/api/client-transactions/:clientId', asyncHandler(async (req, res) => {
    const client = await ownClient(req.user.id, parseId(req.params.clientId, 'clientId'));
    const [rows] = await pool.query(
      'SELECT * FROM client_transactions WHERE client_id = ? ORDER BY transaction_date DESC, created_at DESC, id DESC', [client.id]);
    res.json({ success: true, transactions: rows });
  }));

  router.post('/api/invoices', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const clientId = parseId(req.body.client_id, 'client_id');
    const amount = parseAmount(req.body.amount);
    const description = requireText(req.body.description, 'Description', 2000);
    const dueDate = parseDate(req.body.due_date, 'due_date');
    const status = req.body.status ? oneOf(req.body.status, INVOICE_STATUSES, 'status') : 'draft';
    await ownClient(userId, clientId);
    const [r] = await pool.query(
      'INSERT INTO invoices (client_id, amount, description, due_date, status, created_by) VALUES (?, ?, ?, ?, ?, ?)',
      [clientId, amount, description, dueDate, status, userId]);
    res.status(201).json({ success: true, message: 'Invoice created successfully', invoice_id: r.insertId });
  }));

  router.get('/api/invoices/:clientId', asyncHandler(async (req, res) => {
    const client = await ownClient(req.user.id, parseId(req.params.clientId, 'clientId'));
    const [rows] = await pool.query('SELECT * FROM invoices WHERE client_id = ? ORDER BY created_at DESC, id DESC', [client.id]);
    res.json({ success: true, invoices: rows });
  }));

  router.put('/api/invoices/:id/status', asyncHandler(async (req, res) => {
    const status = oneOf(req.body.status, INVOICE_STATUSES, 'status');
    const [r] = await pool.query('UPDATE invoices SET status = ? WHERE id = ? AND created_by = ?',
      [status, parseId(req.params.id), req.user.id]);
    if (!r.affectedRows) throw new HttpError(404, 'Invoice not found');
    res.json({ success: true, message: 'Invoice status updated successfully' });
  }));

  router.get('/api/client-analytics', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const [[counts]] = await pool.query(
      `SELECT COUNT(*) AS total_clients,
         COALESCE(SUM(customer_status = 'active'), 0) AS active_clients,
         COALESCE(SUM(customer_status = 'inactive'), 0) AS inactive_clients,
         COALESCE(SUM(customer_status = 'prospect'), 0) AS prospect_clients
       FROM customers WHERE created_by = ?`, [userId]);
    const [[inv]] = await pool.query(
      `SELECT COUNT(*) AS pending_invoices FROM invoices WHERE created_by = ? AND status IN ('draft','sent','overdue')`, [userId]);
    const business = await businessSummary(pool, userId);
    res.json({
      success: true,
      analytics: {
        total_clients: Number(counts.total_clients),
        active_clients: Number(counts.active_clients),
        inactive_clients: Number(counts.inactive_clients),
        prospect_clients: Number(counts.prospect_clients),
        total_revenue: business.revenue_collected,
        pending_invoices: Number(inv.pending_invoices),
      },
    });
  }));

  router.get('/api/business/summary', asyncHandler(async (req, res) => {
    res.json({ success: true, business: await businessSummary(pool, req.user.id) });
  }));

  router.post('/api/business/transfer-to-wallet', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const amount = parseAmount(req.body.amount);
    const date = req.body.date ? parseDate(req.body.date, 'date') : todayLocal();
    const result = await withTransaction(pool, async (conn) => {
      // Locking the wallet row serialises all money operations for this user, so two
      // simultaneous transfers cannot both see the same "available" amount.
      await getWalletForUpdate(conn, userId);
      const before = await businessSummary(conn, userId);
      if (amount > before.available) {
        throw new HttpError(400, `Only ₹${before.available.toFixed(2)} is available to transfer`, { available: before.available });
      }
      const { balance, entryId } = await creditWallet(conn, {
        userId, amount, category: 'Business Transfer', date, description: 'Transfer from business revenue',
      });
      await conn.query(
        'INSERT INTO business_transfers (user_id, amount, transfer_date, credit_entry_id) VALUES (?, ?, ?, ?)',
        [userId, amount, date, entryId]);
      return { wallet_balance: balance, business: await businessSummary(conn, userId) };
    });
    res.status(201).json({ success: true, message: 'Transferred to wallet', ...result });
  }));

  return router;
}
