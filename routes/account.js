// The signed-in user's own account: profile, password, sessions, data export and
// account deletion.
//
// Deleting an account removes everything the user owns. The users row itself is kept
// but anonymised, because money transfers and ledger entries of OTHER users refer to
// it (their history must stay intact). The email is freed, so it can sign up again.
import express from 'express';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import { withTransaction } from '../lib/db.js';
import { asyncHandler, HttpError, requireText } from '../lib/http.js';
import { signToken, forgetSession } from '../lib/auth.js';
import { passwordProblem } from './auth.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Tables owned by a user, in an order that is safe to delete (children first).
// [table, owner column]
const OWNED_TABLES = [
  ['reminders', 'user_id'],
  ['notifications', 'user_id'],
  ['business_transfers', 'user_id'],
  ['payslips', 'user_id'],
  ['payroll_history', 'user_id'],
  ['attendance', 'user_id'],
  ['leaves', 'user_id'],
  ['appraisals', 'user_id'],
  ['team_members', 'user_id'],
  ['applicants', 'user_id'],
  ['job_postings', 'user_id'],
  ['stock_movements', 'user_id'],
  ['purchase_orders', 'user_id'], // purchase_order_items cascade
  ['products', 'user_id'],
  ['suppliers', 'user_id'],
  ['invoices', 'created_by'],
  ['client_transactions', 'created_by'],
  ['customers', 'created_by'],
  ['stock_investments', 'user_id'],
  ['credit_entries', 'user_id'],
  ['debit_entries', 'user_id'],
  ['wallet', 'user_id'],
  ['emergency_fund', 'user_id'],
];

async function checkPassword(db, userId, password) {
  const [[row]] = await db.query('SELECT password FROM users WHERE id = ?', [userId]);
  const ok = row && typeof password === 'string' && /^\$2[aby]\$/.test(row.password)
    && await bcrypt.compare(password, row.password);
  if (!ok) throw new HttpError(400, 'Your current password is not correct');
}

async function bumpSessions(db, userId) {
  await db.query('UPDATE users SET token_version = token_version + 1 WHERE id = ?', [userId]);
  forgetSession(userId);
  const [[u]] = await db.query('SELECT id, name, email, token_version FROM users WHERE id = ?', [userId]);
  return { user: { id: u.id, name: u.name, email: u.email }, token: signToken(u) };
}

export function createAccountRouter({ pool, requireAuth }) {
  const router = express.Router();
  router.use('/api/account', requireAuth);

  router.get('/api/account', asyncHandler(async (req, res) => {
    const [[u]] = await pool.query('SELECT id, name, email, created_at FROM users WHERE id = ?', [req.user.id]);
    const [[counts]] = await pool.query(
      `SELECT
         (SELECT COUNT(*) FROM credit_entries WHERE user_id = ?) + (SELECT COUNT(*) FROM debit_entries WHERE user_id = ?) AS entries,
         (SELECT COUNT(*) FROM customers WHERE created_by = ?) AS clients,
         (SELECT COUNT(*) FROM team_members WHERE user_id = ?) AS team_members,
         (SELECT COUNT(*) FROM debts WHERE user_id = ?) AS debts`,
      [u.id, u.id, u.id, u.id, u.id]);
    res.json({ success: true, account: { ...u, counts } });
  }));

  router.put('/api/account/profile', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const name = requireText(req.body.name, 'Name', 100);
    const email = requireText(req.body.email, 'Email', 100).toLowerCase();
    if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Please enter a valid email address');
    if (email !== req.user.email.toLowerCase()) {
      // Changing the sign-in email needs the password.
      await checkPassword(pool, userId, req.body.current_password);
      const [taken] = await pool.query('SELECT id FROM users WHERE email = ? AND id <> ?', [email, userId]);
      if (taken.length) throw new HttpError(400, 'Another account already uses this email');
    }
    try {
      await pool.query('UPDATE users SET name = ?, email = ? WHERE id = ?', [name, email, userId]);
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw new HttpError(400, 'Another account already uses this email');
      throw err;
    }
    forgetSession(userId);
    const [[u]] = await pool.query('SELECT id, name, email, token_version FROM users WHERE id = ?', [userId]);
    res.json({ success: true, message: 'Profile updated', user: { id: u.id, name: u.name, email: u.email }, token: signToken(u) });
  }));

  router.put('/api/account/password', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    await checkPassword(pool, userId, req.body.current_password);
    const problem = passwordProblem(req.body.new_password);
    if (problem) throw new HttpError(400, problem);
    if (req.body.new_password === req.body.current_password) {
      throw new HttpError(400, 'The new password must be different from the current one');
    }
    const hash = await bcrypt.hash(req.body.new_password, 10);
    await pool.query('UPDATE users SET password = ? WHERE id = ?', [hash, userId]);
    // Every other session is signed out; this one gets a fresh token.
    const session = await bumpSessions(pool, userId);
    res.json({ success: true, message: 'Password changed. Other devices have been signed out.', ...session });
  }));

  router.post('/api/account/logout-everywhere', asyncHandler(async (req, res) => {
    const session = await bumpSessions(pool, req.user.id);
    res.json({ success: true, message: 'All other devices have been signed out.', ...session });
  }));

  router.get('/api/account/export', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const data = {};
    const [[u]] = await pool.query('SELECT id, name, email, created_at FROM users WHERE id = ?', [userId]);
    data.account = u;
    for (const [table, owner] of OWNED_TABLES) {
      const [rows] = await pool.query(`SELECT * FROM ${table} WHERE ${owner} = ? ORDER BY id`, [userId]);
      data[table] = rows;
    }
    const [debts] = await pool.query('SELECT * FROM debts WHERE user_id = ? ORDER BY id', [userId]);
    data.debts = debts;
    const [debtTx] = await pool.query(
      `SELECT dt.* FROM debt_transactions dt JOIN debts d ON dt.debt_id = d.id WHERE d.user_id = ? ORDER BY dt.id`, [userId]);
    data.debt_transactions = debtTx;
    const [poItems] = await pool.query(
      `SELECT i.* FROM purchase_order_items i JOIN purchase_orders p ON i.po_id = p.id WHERE p.user_id = ? ORDER BY i.id`, [userId]);
    data.purchase_order_items = poItems;
    const [transfers] = await pool.query(
      'SELECT * FROM money_transfers WHERE sender_id = ? OR recipient_id = ? ORDER BY id', [userId, userId]);
    data.money_transfers = transfers;

    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Disposition', `attachment; filename="penny-pilot-data-${stamp}.json"`);
    res.json({ exported_at: new Date().toISOString(), ...data });
  }));

  router.delete('/api/account', asyncHandler(async (req, res) => {
    const userId = req.user.id;
    await checkPassword(pool, userId, req.body.password);
    if (req.body.confirm !== 'DELETE') throw new HttpError(400, 'Type DELETE to confirm');

    await withTransaction(pool, async (conn) => {
      // Loans shared with other users: keep their side, just drop the link.
      const [debts] = await conn.query('SELECT id FROM debts WHERE user_id = ?', [userId]);
      const debtIds = debts.map((d) => d.id);
      if (debtIds.length) {
        await conn.query('UPDATE debts SET linked_debt_id = NULL WHERE linked_debt_id IN (?)', [debtIds]);
        await conn.query('DELETE FROM debt_transactions WHERE debt_id IN (?)', [debtIds]);
        await conn.query('DELETE FROM debts WHERE id IN (?)', [debtIds]);
      }
      for (const [table, owner] of OWNED_TABLES) {
        await conn.query(`DELETE FROM ${table} WHERE ${owner} = ?`, [userId]);
      }
      // Pending transfers can no longer be completed.
      await conn.query(
        `UPDATE money_transfers SET status = 'rejected'
          WHERE status = 'pending' AND (sender_id = ? OR recipient_id = ?)`, [userId, userId]);
      const unusable = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
      await conn.query(
        `UPDATE users SET name = 'Deleted user', email = ?, password = ?, token_version = token_version + 1,
                deleted_at = NOW() WHERE id = ?`,
        [`deleted-${userId}-${crypto.randomBytes(4).toString('hex')}@deleted.invalid`, unusable, userId]);
    });
    forgetSession(userId);
    res.json({ success: true, message: 'Your account and all its data have been deleted.' });
  }));

  return router;
}
