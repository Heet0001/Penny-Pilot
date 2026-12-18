// Creates or upgrades the Penny Pilot database described in .env.
//
//   npm run db:setup            create missing tables + upgrade an older database
//   npm run db:setup -- --demo  also create two demo users (see README)
//
// Safe to run any number of times. It never drops tables or deletes user data, except
// for removing exact duplicate wallet / emergency-fund rows (older versions could
// create a second row per user; the first one is the one the app always used).
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(root, '.env') });

const DB = process.env.MYSQLDATABASE;
if (!DB || !/^[A-Za-z0-9_]+$/.test(DB)) {
  console.error('MYSQLDATABASE must be set in .env (letters, digits and _ only).');
  process.exit(1);
}

const base = {
  host: process.env.MYSQLHOST,
  port: process.env.MYSQLPORT ? Number(process.env.MYSQLPORT) : 3306,
  user: process.env.MYSQLUSER,
  password: process.env.MYSQLPASSWORD,
  ssl: process.env.MYSQLSSL === 'true' ? { rejectUnauthorized: true } : undefined,
  multipleStatements: true,
};

const CREDIT_ENUM = "'Salary','Debt Taken','Investments Relieved','From Emergency','Other','Debt Given','Money Transfer','Debt Collected','Business Transfer'";
const DEBIT_ENUM = "'Food','Transport','Entertainment','Bills','Emergency','Other','Debt Given','Debt Taken','Payroll','Inventory Purchase','Money Transfer','Investment','Debt Repaid'";

async function main() {
  const server = await mysql.createConnection(base);
  try {
    await server.query(`CREATE DATABASE IF NOT EXISTS \`${DB}\``);
  } catch (e) {
    console.warn(`(Could not create database ${DB}: ${e.message}. Assuming it already exists.)`);
  }
  await server.end();

  const conn = await mysql.createConnection({ ...base, database: DB });
  const step = (msg) => console.log(`  • ${msg}`);
  console.log(`Setting up database "${DB}" on ${base.host}:${base.port}`);

  const schema = fs.readFileSync(path.join(root, 'penny_pilot_unified.sql'), 'utf8');
  await conn.query(schema);
  step('tables created / verified');

  const column = async (table, col) => {
    const [r] = await conn.query(
      'SELECT * FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?', [DB, table, col]);
    return r[0];
  };
  const hasIndex = async (table, name) => {
    const [r] = await conn.query(
      'SELECT 1 FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND index_name = ?', [DB, table, name]);
    return r.length > 0;
  };
  const hasUniqueOn = async (table, col) => {
    const [r] = await conn.query(
      `SELECT index_name FROM information_schema.statistics
       WHERE table_schema = ? AND table_name = ? AND non_unique = 0
       GROUP BY index_name HAVING COUNT(*) = 1 AND MAX(column_name) = ?`, [DB, table, col]);
    return r.length > 0;
  };

  // Ledger categories used by the new modules.
  await conn.query(`ALTER TABLE credit_entries MODIFY COLUMN category ENUM(${CREDIT_ENUM}) NOT NULL`);
  await conn.query(`ALTER TABLE debit_entries MODIFY COLUMN category ENUM(${DEBIT_ENUM}) NOT NULL`);
  step('ledger categories up to date');

  // Debt interest tracking.
  if (!(await column('debts', 'accrued_interest'))) {
    await conn.query('ALTER TABLE debts ADD COLUMN accrued_interest DECIMAL(12,2) NOT NULL DEFAULT 0 AFTER remaining_amount');
    step('added debts.accrued_interest');
  }
  if (!(await column('debts', 'interest_accrued_until'))) {
    await conn.query('ALTER TABLE debts ADD COLUMN interest_accrued_until DATE NULL AFTER accrued_interest');
    step('added debts.interest_accrued_until');
  }
  // Older debts: assume interest was settled up to the last recorded payment.
  await conn.query(
    `UPDATE debts d SET d.interest_accrued_until = COALESCE(
        (SELECT MAX(t.transaction_date) FROM debt_transactions t WHERE t.debt_id = d.id), d.start_date)
     WHERE d.interest_accrued_until IS NULL`);
  await conn.query('UPDATE debts SET remaining_amount = amount WHERE remaining_amount IS NULL');
  // Old rows with nothing left to pay but still open (the old app kept them open for interest).
  const [settled] = await conn.query(
    "UPDATE debts SET status = 'fully_paid' WHERE remaining_amount <= 0 AND accrued_interest <= 0 AND status <> 'fully_paid'"
  );
  if (settled.affectedRows) step(`closed ${settled.affectedRows} debt(s) with nothing left to pay`);

  // One wallet / emergency fund row per user.
  for (const [table, index] of [['wallet', 'uniq_wallet_user'], ['emergency_fund', 'uniq_emergency_user']]) {
    if (!(await hasUniqueOn(table, 'user_id'))) {
      const [del] = await conn.query(
        `DELETE t FROM ${table} t JOIN (SELECT user_id, MIN(id) AS keep_id FROM ${table} GROUP BY user_id) k
           ON t.user_id = k.user_id AND t.id <> k.keep_id`);
      await conn.query(`ALTER TABLE ${table} ADD UNIQUE KEY ${index} (user_id)`);
      step(`${table}: one row per user enforced (${del.affectedRows} duplicate row(s) removed)`);
    }
  }

  // Client transactions survive client deletion (business balance stays correct).
  const [fks] = await conn.query(
    `SELECT rc.constraint_name AS name, rc.delete_rule AS rule
     FROM information_schema.referential_constraints rc
     JOIN information_schema.key_column_usage k
       ON k.constraint_schema = rc.constraint_schema AND k.constraint_name = rc.constraint_name
     WHERE rc.constraint_schema = ? AND rc.table_name = 'client_transactions' AND k.column_name = 'client_id'`, [DB]);
  if (fks.length && fks[0].rule !== 'SET NULL') {
    await conn.query(`ALTER TABLE client_transactions DROP FOREIGN KEY \`${fks[0].name}\``);
    await conn.query('ALTER TABLE client_transactions MODIFY client_id INT NULL');
    await conn.query(
      `ALTER TABLE client_transactions ADD CONSTRAINT fk_client_transactions_client
         FOREIGN KEY (client_id) REFERENCES customers(id) ON DELETE SET NULL`);
    step('client_transactions.client_id now survives client deletion');
  }

  for (const [table, name, cols] of [
    ['customers', 'idx_customers_owner_email', '(created_by, email)'],
    ['client_transactions', 'idx_client_transactions_owner', '(created_by)'],
    ['invoices', 'idx_invoices_owner', '(created_by)'],
  ]) {
    if (!(await hasIndex(table, name))) {
      await conn.query(`ALTER TABLE ${table} ADD INDEX ${name} ${cols}`);
      step(`added index ${name}`);
    }
  }

  // Older versions stored some passwords in plain text. Hash them so those users can
  // still sign in (sign-in now only accepts bcrypt hashes).
  const [plain] = await conn.query("SELECT id, password FROM users WHERE password NOT LIKE '$2%'");
  for (const u of plain) {
    await conn.query('UPDATE users SET password = ? WHERE id = ?', [await bcrypt.hash(u.password, 10), u.id]);
  }
  if (plain.length) step(`hashed ${plain.length} plain-text password(s)`);

  // Every user gets a wallet and emergency fund row.
  await conn.query('INSERT IGNORE INTO wallet (user_id, balance) SELECT id, 0 FROM users');
  await conn.query('INSERT IGNORE INTO emergency_fund (user_id, balance) SELECT id, 0 FROM users');

  // The old Clients page moved business money to the wallet as an 'Other' credit
  // ("Business Money Relieved - ...") and remembered it only in the browser. Record
  // those as business transfers so the same revenue cannot be transferred again.
  const LEGACY = "c.category = 'Other' AND c.description LIKE 'Business Money Relieved%'";
  const [imported] = await conn.query(
    `INSERT INTO business_transfers (user_id, amount, transfer_date, credit_entry_id)
     SELECT c.user_id, c.amount, c.entry_date, c.id FROM credit_entries c
      WHERE ${LEGACY} AND NOT EXISTS (SELECT 1 FROM business_transfers b WHERE b.credit_entry_id = c.id)`
  );
  await conn.query(
    `UPDATE credit_entries c SET c.category = 'Business Transfer'
      WHERE ${LEGACY} AND EXISTS (SELECT 1 FROM business_transfers b WHERE b.credit_entry_id = c.id)`
  );
  if (imported.affectedRows) step(`imported ${imported.affectedRows} old business-to-wallet transfer(s)`);

  if (process.argv.includes('--demo')) {
    const demo = [
      ['Demo User', 'demo@pennypilot.local'],
      ['Second Demo', 'demo2@pennypilot.local'],
    ];
    const hash = await bcrypt.hash('Demo@1234', 10);
    for (const [name, email] of demo) {
      await conn.query('INSERT IGNORE INTO users (name, email, password) VALUES (?, ?, ?)', [name, email, hash]);
    }
    await conn.query('INSERT IGNORE INTO wallet (user_id, balance) SELECT id, 0 FROM users');
    await conn.query('INSERT IGNORE INTO emergency_fund (user_id, balance) SELECT id, 0 FROM users');
    step('demo users: demo@pennypilot.local and demo2@pennypilot.local (password Demo@1234)');
  }

  await conn.end();
  console.log('Database is ready.');
}

main().catch((err) => {
  console.error('Database setup failed:', err.message);
  process.exit(1);
});
