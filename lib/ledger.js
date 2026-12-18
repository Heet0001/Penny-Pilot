// The only place that changes money balances.
//
// Every function takes a connection that is already inside a transaction (see
// withTransaction). Balances are changed under a row lock (SELECT ... FOR UPDATE),
// so two requests can never both read the same old balance and overwrite each other.
// Every wallet change should be paired with a credit/debit entry so the dashboard
// history always explains the balance.
import { HttpError, round2 } from './http.js';

export const CREDIT_CATEGORIES = [
  'Salary', 'Debt Taken', 'Investments Relieved', 'From Emergency', 'Other', 'Debt Given',
  'Money Transfer', 'Debt Collected', 'Business Transfer',
];
export const DEBIT_CATEGORIES = [
  'Food', 'Transport', 'Entertainment', 'Bills', 'Emergency', 'Other', 'Debt Given', 'Debt Taken',
  'Payroll', 'Inventory Purchase', 'Money Transfer', 'Investment', 'Debt Repaid',
];

// Categories a user may pick by hand on the dashboard. The rest are written by the
// modules that own them (transfers, debts, payroll, ...).
export const MANUAL_CREDIT_CATEGORIES = ['Salary', 'Other'];
export const MANUAL_DEBIT_CATEGORIES = ['Food', 'Transport', 'Entertainment', 'Bills', 'Other'];

async function lockBalanceRow(conn, table, userId) {
  await conn.query(`INSERT IGNORE INTO ${table} (user_id, balance) VALUES (?, 0)`, [userId]);
  const [rows] = await conn.query(`SELECT balance FROM ${table} WHERE user_id = ? FOR UPDATE`, [userId]);
  return Number(rows[0].balance);
}

// Lock several wallets in a fixed order (ascending user id) to avoid deadlocks when
// two transfers between the same pair of users run at the same time.
export async function lockWallets(conn, userIds) {
  const ids = [...new Set(userIds)].sort((a, b) => a - b);
  const balances = {};
  for (const id of ids) balances[id] = await lockBalanceRow(conn, 'wallet', id);
  return balances;
}

export async function getWalletForUpdate(conn, userId) {
  return lockBalanceRow(conn, 'wallet', userId);
}

async function changeBalance(conn, table, label, userId, delta) {
  const current = await lockBalanceRow(conn, table, userId);
  const next = round2(current + delta);
  if (next < 0) {
    throw new HttpError(400, `Insufficient ${label} balance. Available: ₹${current.toFixed(2)}, required: ₹${round2(-delta).toFixed(2)}`, {
      available: current,
      required: round2(-delta),
    });
  }
  await conn.query(`UPDATE ${table} SET balance = ? WHERE user_id = ?`, [next, userId]);
  return next;
}

// delta > 0 adds money, delta < 0 removes it (rejected if it would go below zero).
export function changeWallet(conn, userId, delta) {
  return changeBalance(conn, 'wallet', 'wallet', userId, delta);
}

export function changeEmergencyFund(conn, userId, delta) {
  return changeBalance(conn, 'emergency_fund', 'emergency fund', userId, delta);
}

export async function addCreditEntry(conn, { userId, amount, category, date, description }) {
  if (!CREDIT_CATEGORIES.includes(category)) throw new Error(`Unknown credit category ${category}`);
  const [r] = await conn.query(
    'INSERT INTO credit_entries (user_id, amount, category, entry_date, description) VALUES (?, ?, ?, ?, ?)',
    [userId, amount, category, date, description || null],
  );
  return r.insertId;
}

export async function addDebitEntry(conn, { userId, amount, category, date, description }) {
  if (!DEBIT_CATEGORIES.includes(category)) throw new Error(`Unknown debit category ${category}`);
  const [r] = await conn.query(
    'INSERT INTO debit_entries (user_id, amount, category, entry_date, description) VALUES (?, ?, ?, ?, ?)',
    [userId, amount, category, date, description || null],
  );
  return r.insertId;
}

// Money in: wallet + amount and a credit entry, in one step.
export async function creditWallet(conn, entry) {
  const balance = await changeWallet(conn, entry.userId, entry.amount);
  const entryId = await addCreditEntry(conn, entry);
  return { balance, entryId };
}

// Money out: wallet - amount (must be covered) and a debit entry, in one step.
export async function debitWallet(conn, entry) {
  const balance = await changeWallet(conn, entry.userId, -entry.amount);
  const entryId = await addDebitEntry(conn, entry);
  return { balance, entryId };
}
