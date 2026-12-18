// Money transfers between users. The sender creates a pending request; money only
// moves when the recipient accepts it, in one transaction that debits the sender,
// credits the recipient and records both entries — or does nothing at all.
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, HttpError, parseAmount, parseId, oneOf, optionalText, optionalDate, todayLocal, round2,
} from '../lib/http.js';
import { lockWallets, changeWallet, addCreditEntry, addDebitEntry } from '../lib/ledger.js';

export function createTransfersRouter({ pool, requireAuth }) {
  const router = express.Router();

  router.get('/check-user-exists', requireAuth, asyncHandler(async (req, res) => {
    const email = typeof req.query.email === 'string' ? req.query.email.trim() : '';
    if (!email) throw new HttpError(400, 'Email is required');
    const [rows] = await pool.query('SELECT id FROM users WHERE email = ?', [email]);
    res.json({ exists: rows.length > 0 });
  }));

  router.post('/create-money-transfer', requireAuth, asyncHandler(async (req, res) => {
    const senderId = req.user.id;
    const recipientEmail = typeof req.body.recipient_email === 'string' ? req.body.recipient_email.trim() : '';
    if (!recipientEmail) throw new HttpError(400, 'Recipient email is required');
    const amount = parseAmount(req.body.amount);
    const transferType = oneOf(req.body.transfer_type, ['debt', 'expense'], 'transfer_type');
    const description = optionalText(req.body.description, 1000);

    let dueDate = null;
    let interestRate = null;
    let repaymentTerms = '';
    let isRecurring = false;
    if (transferType === 'debt') {
      dueDate = optionalDate(req.body.due_date, 'due_date');
      if (!dueDate) throw new HttpError(400, 'Due date is required for debt transfers');
      if (dueDate <= todayLocal()) throw new HttpError(400, 'Due date must be in the future');
      interestRate = Number(req.body.interest_rate || 0);
      if (!Number.isFinite(interestRate) || interestRate < 0 || interestRate > 100) {
        throw new HttpError(400, 'Interest rate must be between 0 and 100');
      }
      repaymentTerms = optionalText(req.body.repayment_terms, 1000) || '';
      isRecurring = !!req.body.is_recurring;
    }

    const [recipients] = await pool.query('SELECT id, name FROM users WHERE email = ?', [recipientEmail]);
    if (!recipients.length) throw new HttpError(404, 'Recipient not found');
    const recipientId = recipients[0].id;
    if (recipientId === senderId) throw new HttpError(400, 'You cannot send money to yourself');

    const [dups] = await pool.query(
      `SELECT id FROM money_transfers
       WHERE sender_id = ? AND recipient_id = ? AND amount = ? AND transfer_type = ? AND status = 'pending'
         AND created_at > DATE_SUB(NOW(), INTERVAL 1 MINUTE)`,
      [senderId, recipientId, amount, transferType],
    );
    if (dups.length) {
      throw new HttpError(400, 'A similar transfer was already initiated in the last minute. Please wait before trying again.');
    }

    // Early check so the sender gets immediate feedback. The real check happens again
    // (under lock) when the recipient accepts.
    const [[w]] = await pool.query('SELECT COALESCE(MAX(balance), 0) AS balance FROM wallet WHERE user_id = ?', [senderId]);
    if (Number(w.balance) < amount) throw new HttpError(400, 'Insufficient wallet balance');

    const [r] = await pool.query(
      `INSERT INTO money_transfers
         (sender_id, recipient_id, amount, description, transfer_type, due_date, interest_rate, repayment_terms, is_recurring, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      [senderId, recipientId, amount, description, transferType, dueDate, interestRate, repaymentTerms, isRecurring],
    );
    res.status(201).json({
      success: true, message: 'Transfer created successfully', transfer_id: r.insertId, sender_name: req.user.name,
    });
  }));

  router.post('/respond-to-transfer', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const transferId = parseId(req.body.transfer_id, 'transfer_id');
    const response = oneOf(req.body.response, ['accepted', 'rejected'], 'response');

    const result = await withTransaction(pool, async (conn) => {
      const [rows] = await conn.query('SELECT * FROM money_transfers WHERE id = ? FOR UPDATE', [transferId]);
      const t = rows[0];
      if (!t || t.recipient_id !== userId) throw new HttpError(404, 'Transfer not found');
      if (t.status !== 'pending') throw new HttpError(400, 'Transfer has already been processed');

      if (response === 'accepted') {
        const amount = round2(Number(t.amount));
        const balances = await lockWallets(conn, [t.sender_id, t.recipient_id]);
        if (balances[t.sender_id] < amount) {
          throw new HttpError(400, 'The sender no longer has enough balance for this transfer. Ask them to top up and try again.');
        }
        const [users] = await conn.query('SELECT id, name FROM users WHERE id IN (?, ?)', [t.sender_id, t.recipient_id]);
        const nameOf = Object.fromEntries(users.map((u) => [u.id, u.name]));
        const note = (t.description && String(t.description).trim()) || 'No description';
        const date = todayLocal();
        await changeWallet(conn, t.sender_id, -amount);
        await changeWallet(conn, t.recipient_id, amount);
        await addDebitEntry(conn, {
          userId: t.sender_id, amount, category: 'Money Transfer', date,
          description: `Transfer to ${nameOf[t.recipient_id] || 'user'}: ${note}`,
        });
        await addCreditEntry(conn, {
          userId: t.recipient_id, amount, category: 'Money Transfer', date,
          description: `Received from ${nameOf[t.sender_id] || 'user'}: ${note}`,
        });
      }
      await conn.query('UPDATE money_transfers SET status = ? WHERE id = ?', [response, transferId]);
      return { transfer_id: transferId };
    });
    res.json({ success: true, message: `Transfer ${response} successfully`, ...result, entries_recorded: true });
  }));

  router.get(['/get-pending-transfers', '/get-pending-transfers/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT mt.*, u.name AS sender_name, u.email AS sender_email
       FROM money_transfers mt JOIN users u ON mt.sender_id = u.id
       WHERE mt.recipient_id = ? AND mt.status = 'pending'
       ORDER BY mt.created_at DESC`, [req.user.id]);
    res.json({ success: true, transfers: rows });
  }));

  router.get(['/get-sent-transfers', '/get-sent-transfers/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT mt.*, u.name AS recipient_name, u.email AS recipient_email
       FROM money_transfers mt JOIN users u ON mt.recipient_id = u.id
       WHERE mt.sender_id = ?
       ORDER BY mt.created_at DESC`, [req.user.id]);
    res.json({ success: true, transfers: rows });
  }));

  router.get(['/get-received-transfers', '/get-received-transfers/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT mt.*, u.name AS sender_name, u.email AS sender_email
       FROM money_transfers mt JOIN users u ON mt.sender_id = u.id
       WHERE mt.recipient_id = ? AND mt.status != 'pending'
       ORDER BY mt.created_at DESC`, [req.user.id]);
    res.json({ success: true, transfers: rows });
  }));

  return router;
}
