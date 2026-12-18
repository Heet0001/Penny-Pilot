// Dashboard money: income/expense entries, wallet and emergency fund.
// The URLs keep their old shape (some contain :userId) but the user always comes
// from the login token; ids in the URL or body are ignored.
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, parseAmount, parseDate, oneOf, optionalText,
} from '../lib/http.js';
import {
  creditWallet, debitWallet, changeWallet, changeEmergencyFund, addCreditEntry,
  MANUAL_CREDIT_CATEGORIES, MANUAL_DEBIT_CATEGORIES,
} from '../lib/ledger.js';

export function createFinanceRouter({ pool, requireAuth }) {
  const router = express.Router();

  async function balances(userId) {
    const [[w]] = await pool.query('SELECT COALESCE(MAX(balance), 0) AS balance FROM wallet WHERE user_id = ?', [userId]);
    const [[e]] = await pool.query('SELECT COALESCE(MAX(balance), 0) AS balance FROM emergency_fund WHERE user_id = ?', [userId]);
    return { wallet: Number(w.balance), emergency: Number(e.balance) };
  }

  // Wallet -> emergency fund. Recorded as an 'Emergency' expense.
  async function depositToEmergency(conn, userId, amount, date, description) {
    const { balance, entryId } = await debitWallet(conn, {
      userId, amount, category: 'Emergency', date, description: description || 'Emergency fund contribution',
    });
    const emergency = await changeEmergencyFund(conn, userId, amount);
    return { wallet_balance: balance, emergency_balance: emergency, id: entryId };
  }

  // Emergency fund -> wallet. Recorded as 'From Emergency' income.
  async function withdrawFromEmergency(conn, userId, amount, date, description) {
    const emergency = await changeEmergencyFund(conn, userId, -amount);
    const balance = await changeWallet(conn, userId, amount);
    const entryId = await addCreditEntry(conn, {
      userId, amount, category: 'From Emergency', date, description: description || 'Emergency fund withdrawal',
    });
    return { wallet_balance: balance, emergency_balance: emergency, id: entryId };
  }

  router.post('/add-credit', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const amount = parseAmount(req.body.amount);
    const date = parseDate(req.body.entry_date, 'entry_date');
    const category = oneOf(req.body.category, [...MANUAL_CREDIT_CATEGORIES, 'From Emergency'], 'category');
    const description = optionalText(req.body.description);

    const result = await withTransaction(pool, async (conn) => {
      if (category === 'From Emergency') return withdrawFromEmergency(conn, userId, amount, date, description);
      const r = await creditWallet(conn, { userId, amount, category, date, description });
      return { wallet_balance: r.balance, id: r.entryId };
    });
    res.status(201).json({ success: true, message: 'Credit entry added successfully', entry_id: result.id, ...result });
  }));

  router.post('/add-debit', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const amount = parseAmount(req.body.amount);
    const date = parseDate(req.body.entry_date, 'entry_date');
    const category = oneOf(req.body.category, [...MANUAL_DEBIT_CATEGORIES, 'Emergency'], 'category');
    const description = optionalText(req.body.description);

    const result = await withTransaction(pool, async (conn) => {
      if (category === 'Emergency') return depositToEmergency(conn, userId, amount, date, description);
      const r = await debitWallet(conn, { userId, amount, category, date, description });
      return { wallet_balance: r.balance, id: r.entryId };
    });
    res.status(201).json({ success: true, message: 'Debit entry added successfully', ...result });
  }));

  router.post('/emergency-fund/deposit', requireAuth, asyncHandler(async (req, res) => {
    const amount = parseAmount(req.body.amount);
    const date = parseDate(req.body.entry_date, 'entry_date');
    const result = await withTransaction(pool, (conn) => depositToEmergency(conn, req.user.id, amount, date, optionalText(req.body.description)));
    res.status(201).json({ success: true, message: 'Added to emergency fund', ...result });
  }));

  router.post('/emergency-fund/withdraw', requireAuth, asyncHandler(async (req, res) => {
    const amount = parseAmount(req.body.amount);
    const date = parseDate(req.body.entry_date, 'entry_date');
    const result = await withTransaction(pool, (conn) => withdrawFromEmergency(conn, req.user.id, amount, date, optionalText(req.body.description)));
    res.status(201).json({ success: true, message: 'Withdrawn from emergency fund', ...result });
  }));

  router.get('/get-entries', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const [credit] = await pool.query(
      'SELECT * FROM credit_entries WHERE user_id = ? ORDER BY entry_date DESC, created_at DESC, id DESC', [userId]);
    const [debit] = await pool.query(
      'SELECT * FROM debit_entries WHERE user_id = ? ORDER BY entry_date DESC, created_at DESC, id DESC', [userId]);
    res.json({ success: true, entries: { credit, debit } });
  }));

  router.get(['/get-wallet-balance', '/get-wallet-balance/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const b = await balances(req.user.id);
    res.json({ success: true, balance: b.wallet });
  }));

  router.get(['/get-emergency-fund', '/get-emergency-fund/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const b = await balances(req.user.id);
    res.json({ success: true, balance: b.emergency });
  }));

  router.get('/api/balances', requireAuth, asyncHandler(async (req, res) => {
    const b = await balances(req.user.id);
    res.json({ success: true, wallet: b.wallet, emergency_fund: b.emergency });
  }));

  // Old endpoints that let the browser set any balance directly. Removed on purpose.
  router.post(['/update-wallet', '/update-emergency-fund'], (req, res) => {
    res.status(410).json({ success: false, error: 'This endpoint was removed. Balances are calculated by the server.' });
  });

  return router;
}
