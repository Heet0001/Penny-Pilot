// Debts the user lent ("given") or borrowed ("received").
//   given:    lending takes money out of the wallet (expense 'Debt Given'),
//             collecting puts it back (income 'Debt Collected').
//   received: borrowing adds money to the wallet (income 'Debt Taken'),
//             repaying takes it out (expense 'Debt Repaid').
// Interest math lives in lib/debts.js.
//
// Loans sent through Money Transfer are linked: the lender's 'given' row and the
// borrower's 'received' row point at each other. Only the borrower records payments;
// each payment moves money from the borrower's wallet to the lender's and updates
// both rows in one transaction.
import express from 'express';
import { withTransaction } from '../lib/db.js';
import {
  asyncHandler, HttpError, parseAmount, parseDate, parseId, oneOf, optionalText, todayLocal, round2,
} from '../lib/http.js';
import { creditWallet, debitWallet, lockWallets } from '../lib/ledger.js';
import { notify } from '../lib/notify.js';
import { debtPosition, applyPayment, daysBetween } from '../lib/debts.js';

function decorate(debt, today) {
  const pos = debtPosition(debt, today);
  return {
    ...debt,
    current_interest: pos.interest,
    total_amount: pos.total,
    days_remaining: Math.max(0, daysBetween(today, debt.due_date)),
    is_overdue: debt.status !== 'fully_paid' && today > String(debt.due_date),
  };
}

export function createDebtsRouter({ pool, requireAuth }) {
  const router = express.Router();

  async function loadDebt(userId, debtId, conn = pool, lock = false) {
    const [rows] = await conn.query(
      `SELECT * FROM debts WHERE id = ? AND user_id = ?${lock ? ' FOR UPDATE' : ''}`, [debtId, userId]);
    if (!rows.length) throw new HttpError(404, 'Debt not found');
    return rows[0];
  }

  router.post('/add-debt', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const amount = parseAmount(req.body.amount);
    const debtType = oneOf(req.body.debt_type, ['given', 'received'], 'debt_type');
    const startDate = parseDate(req.body.start_date, 'start_date');
    const dueDate = parseDate(req.body.due_date, 'due_date');
    if (dueDate <= startDate) throw new HttpError(400, 'Due date must be after the start date');
    if (startDate > todayLocal()) throw new HttpError(400, 'Start date cannot be in the future');
    const interestRate = Number(req.body.interest_rate || 0);
    if (!Number.isFinite(interestRate) || interestRate < 0 || interestRate > 100) {
      throw new HttpError(400, 'Interest rate must be between 0 and 100');
    }
    const interestType = oneOf(req.body.interest_type || 'simple', ['simple', 'compound'], 'interest_type');
    const counterparty = optionalText(req.body.counterparty, 255) || '';
    const description = optionalText(req.body.description) || '';

    const id = await withTransaction(pool, async (conn) => {
      const [r] = await conn.query(
        `INSERT INTO debts
           (user_id, amount, interest_rate, interest_type, start_date, due_date, description, counterparty,
            debt_type, remaining_amount, accrued_interest, interest_accrued_until)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
        [userId, amount, interestRate, interestType, startDate, dueDate, description, counterparty,
          debtType, amount, startDate],
      );
      const who = counterparty || 'someone';
      if (debtType === 'given') {
        await debitWallet(conn, { userId, amount, category: 'Debt Given', date: startDate, description: `Lent to ${who}` });
      } else {
        await creditWallet(conn, { userId, amount, category: 'Debt Taken', date: startDate, description: `Borrowed from ${who}` });
      }
      return r.insertId;
    });
    res.status(201).json({ success: true, message: 'Debt entry added successfully', id });
  }));

  router.get(['/get-debts', '/get-debts/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const today = todayLocal();
    const [rows] = await pool.query('SELECT * FROM debts WHERE user_id = ? ORDER BY due_date ASC, id ASC', [req.user.id]);
    const debts = rows.map((d) => decorate(d, today));
    const sum = (type) => round2(debts.filter((d) => d.debt_type === type).reduce((s, d) => s + d.total_amount, 0)).toFixed(2);
    res.json({
      success: true,
      debts,
      statistics: {
        total_given: sum('given'),
        total_received: sum('received'),
        active_debts: debts.filter((d) => d.status !== 'fully_paid').length,
        overdue_debts: debts.filter((d) => d.is_overdue).length,
      },
    });
  }));

  router.get('/get-debt-due/:debtId', requireAuth, asyncHandler(async (req, res) => {
    const debt = await loadDebt(req.user.id, parseId(req.params.debtId, 'debtId'));
    const date = req.query.date ? parseDate(req.query.date, 'date') : todayLocal();
    const pos = debtPosition(debt, date);
    res.json({ success: true, total_due: pos.total, principal: pos.principal, interest: pos.interest });
  }));

  router.post('/collect-debt', requireAuth, asyncHandler(async (req, res) => {
    const userId = req.user.id;
    const debtId = parseId(req.body.debt_id, 'debt_id');
    const amount = parseAmount(req.body.amount);
    const date = parseDate(req.body.transaction_date, 'transaction_date');
    if (date > todayLocal()) throw new HttpError(400, 'Payment date cannot be in the future');
    const description = optionalText(req.body.description) || '';

    const result = await withTransaction(pool, async (conn) => {
      const debt = await loadDebt(userId, debtId, conn, true);
      if (debt.linked_debt_id && debt.debt_type === 'given') {
        throw new HttpError(400,
          `This loan was sent through Money Transfer, so ${debt.counterparty || 'the borrower'} repays it from their own account. You will be credited automatically.`);
      }
      let linked = null;
      if (debt.linked_debt_id) {
        const [rows] = await conn.query('SELECT * FROM debts WHERE id = ? FOR UPDATE', [debt.linked_debt_id]);
        linked = rows[0] || null;
        if (linked) await lockWallets(conn, [userId, linked.user_id]);
      }

      const p = applyPayment(debt, amount, date);
      if (p.error) throw new HttpError(400, p.error, p.total_due !== undefined ? { total_due: p.total_due } : {});

      const saveDebt = async (id, type) => {
        await conn.query(
          `UPDATE debts SET remaining_amount = ?, accrued_interest = ?, interest_accrued_until = ?, status = ?
           WHERE id = ?`,
          [p.remainingPrincipal, p.remainingInterest, p.accruedUntil, p.status, id],
        );
        await conn.query(
          `INSERT INTO debt_transactions
             (debt_id, amount, principal_payment, interest_payment, transaction_date, transaction_type, description)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [id, amount, p.principalPaid, p.interestPaid, date, type === 'given' ? 'collection' : 'payment', description],
        );
      };
      await saveDebt(debtId, debt.debt_type);

      const who = debt.counterparty || 'someone';
      if (debt.debt_type === 'given') {
        await creditWallet(conn, { userId, amount, category: 'Debt Collected', date, description: `Collected from ${who}` });
      } else {
        await debitWallet(conn, { userId, amount, category: 'Debt Repaid', date, description: `Repaid to ${who}` });
      }

      if (linked) {
        await saveDebt(linked.id, linked.debt_type);
        await creditWallet(conn, {
          userId: linked.user_id, amount, category: 'Debt Collected', date,
          description: `Repaid by ${linked.counterparty || 'borrower'}`,
        });
        await notify(conn, {
          userId: linked.user_id, refType: 'debt', refId: linked.id, severity: 'success',
          title: `${linked.counterparty || 'A borrower'} repaid ₹${amount.toFixed(2)}`,
          body: p.status === 'fully_paid' ? 'The loan is now fully paid.' : `₹${p.remainingTotal.toFixed(2)} is still outstanding.`,
        });
      }
      return p;
    });
    res.json({
      success: true,
      message: 'Debt collection/payment processed successfully',
      new_status: result.status,
      remaining_principal: result.remainingPrincipal,
      remaining_interest: result.remainingInterest,
      remaining_total: result.remainingTotal,
      interest_paid: result.interestPaid,
      principal_paid: result.principalPaid,
    });
  }));

  router.get('/debt-transactions/:debtId', requireAuth, asyncHandler(async (req, res) => {
    const debt = await loadDebt(req.user.id, parseId(req.params.debtId, 'debtId'));
    const [rows] = await pool.query(
      'SELECT * FROM debt_transactions WHERE debt_id = ? ORDER BY transaction_date DESC, id DESC', [debt.id]);
    res.json({ success: true, transactions: rows });
  }));

  router.get(['/user-debt-transactions', '/user-debt-transactions/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT dt.*, d.debt_type, d.counterparty
       FROM debt_transactions dt JOIN debts d ON dt.debt_id = d.id
       WHERE d.user_id = ?
       ORDER BY dt.transaction_date DESC, dt.id DESC`, [req.user.id]);
    res.json({ success: true, transactions: rows });
  }));

  router.get(['/recent-transactions', '/recent-transactions/:userId'], requireAuth, asyncHandler(async (req, res) => {
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 10, 1), 100);
    const [rows] = await pool.query(
      `SELECT dt.* FROM debt_transactions dt JOIN debts d ON dt.debt_id = d.id
       WHERE d.user_id = ? ORDER BY dt.transaction_date DESC, dt.id DESC LIMIT ?`, [req.user.id, limit]);
    res.json({ success: true, transactions: rows });
  }));

  return router;
}
