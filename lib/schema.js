// Creates or upgrades the Penny Pilot database. Used by `npm run db:setup` and,
// automatically, every time the server starts, so a deploy needs no manual step.
//
// Safe to run any number of times. It never drops tables or deletes user data, except
// for removing exact duplicate wallet / emergency-fund rows (older versions could
// create a second row per user; the first one is the one the app always used).
// Each upgrade step is independent: if one fails it is reported and the rest still run.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import mysql from 'mysql2/promise';
import bcrypt from 'bcrypt';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CREDIT_ENUM = "'Salary','Debt Taken','Investments Relieved','From Emergency','Other','Debt Given','Money Transfer','Debt Collected','Business Transfer'";
const DEBIT_ENUM = "'Food','Transport','Entertainment','Bills','Emergency','Other','Debt Given','Debt Taken','Payroll','Inventory Purchase','Money Transfer','Investment','Debt Repaid'";

export function connectionOptions(env = process.env) {
  return {
    host: env.MYSQLHOST,
    port: env.MYSQLPORT ? Number(env.MYSQLPORT) : 3306,
    user: env.MYSQLUSER,
    password: env.MYSQLPASSWORD,
    ssl: env.MYSQLSSL === 'true' ? { rejectUnauthorized: true } : undefined,
    multipleStatements: true,
    connectTimeout: 20000,
  };
}

/**
 * Creates the tables if needed and upgrades a database made by an older version.
 * Throws only if the database cannot be reached or the base tables cannot be created;
 * a failed upgrade step is returned in `warnings` and the remaining steps still run.
 */
export async function setupDatabase(env = process.env, { demo = false, log = console.log } = {}) {
  const DB = env.MYSQLDATABASE;
  if (!DB || !/^[A-Za-z0-9_]+$/.test(DB)) {
    throw new Error('MYSQLDATABASE must be set (letters, digits and _ only).');
  }
  const base = connectionOptions(env);
  const step = (msg) => log(`  • ${msg}`);
  const warnings = [];

  const server = await mysql.createConnection(base);
  try {
    await server.query(`CREATE DATABASE IF NOT EXISTS \`${DB}\``);
  } catch {
    // Managed hosts often forbid CREATE DATABASE; the database then already exists.
  } finally {
    await server.end();
  }

  const conn = await mysql.createConnection({ ...base, database: DB });
  const upgrade = async (name, work) => {
    try {
      await work();
    } catch (e) {
      warnings.push(`${name}: ${e.message}`);
      log(`  ! ${name} failed: ${e.message}`);
    }
  };
  const column = async (table, col) => {
    const [r] = await conn.query(
      `SELECT column_type AS type FROM information_schema.columns
        WHERE table_schema = ? AND table_name = ? AND column_name = ?`, [DB, table, col]);
    return r[0];
  };
  const hasIndex = async (table, name) => {
    const [r] = await conn.query(
      'SELECT 1 FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND index_name = ?',
      [DB, table, name]);
    return r.length > 0;
  };
  const hasUniqueOn = async (table, col) => {
    const [r] = await conn.query(
      `SELECT index_name FROM information_schema.statistics
        WHERE table_schema = ? AND table_name = ? AND non_unique = 0
        GROUP BY index_name HAVING COUNT(*) = 1 AND MAX(column_name) = ?`, [DB, table, col]);
    return r.length > 0;
  };
  const enumMatches = async (table, col, values) => {
    const c = await column(table, col);
    const norm = (s) => String(s || '').toLowerCase().replace(/\s+/g, '');
    return Boolean(c) && norm(c.type) === norm(`enum(${values})`);
  };

  try {
    log(`Setting up database "${DB}" on ${base.host}:${base.port}`);
    const schema = fs.readFileSync(path.join(root, 'penny_pilot_unified.sql'), 'utf8');
    await conn.query(schema);
    step('tables created / verified');

    await upgrade('ledger categories', async () => {
      let changed = false;
      if (!(await enumMatches('credit_entries', 'category', CREDIT_ENUM))) {
        await conn.query(`ALTER TABLE credit_entries MODIFY COLUMN category ENUM(${CREDIT_ENUM}) NOT NULL`);
        changed = true;
      }
      if (!(await enumMatches('debit_entries', 'category', DEBIT_ENUM))) {
        await conn.query(`ALTER TABLE debit_entries MODIFY COLUMN category ENUM(${DEBIT_ENUM}) NOT NULL`);
        changed = true;
      }
      if (changed) step('ledger categories updated');
    });

    await upgrade('debt interest tracking', async () => {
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
        "UPDATE debts SET status = 'fully_paid' WHERE remaining_amount <= 0 AND accrued_interest <= 0 AND status <> 'fully_paid'");
      if (settled.affectedRows) step(`closed ${settled.affectedRows} debt(s) with nothing left to pay`);
    });

    for (const [table, index] of [['wallet', 'uniq_wallet_user'], ['emergency_fund', 'uniq_emergency_user']]) {
      await upgrade(`one ${table} row per user`, async () => {
        if (await hasUniqueOn(table, 'user_id')) return;
        const [del] = await conn.query(
          `DELETE t FROM ${table} t JOIN (SELECT user_id, MIN(id) AS keep_id FROM ${table} GROUP BY user_id) k
             ON t.user_id = k.user_id AND t.id <> k.keep_id`);
        await conn.query(`ALTER TABLE ${table} ADD UNIQUE KEY ${index} (user_id)`);
        step(`${table}: one row per user enforced (${del.affectedRows} duplicate row(s) removed)`);
      });
    }

    await upgrade('client transactions survive client deletion', async () => {
      const [fks] = await conn.query(
        `SELECT rc.constraint_name AS name, rc.delete_rule AS rule
           FROM information_schema.referential_constraints rc
           JOIN information_schema.key_column_usage k
             ON k.constraint_schema = rc.constraint_schema AND k.constraint_name = rc.constraint_name
          WHERE rc.constraint_schema = ? AND rc.table_name = 'client_transactions' AND k.column_name = 'client_id'`,
        [DB]);
      if (!fks.length || fks[0].rule === 'SET NULL') return;
      await conn.query(`ALTER TABLE client_transactions DROP FOREIGN KEY \`${fks[0].name}\``);
      await conn.query('ALTER TABLE client_transactions MODIFY client_id INT NULL');
      await conn.query(
        `ALTER TABLE client_transactions ADD CONSTRAINT fk_client_transactions_client
           FOREIGN KEY (client_id) REFERENCES customers(id) ON DELETE SET NULL`);
      step('client_transactions.client_id now survives client deletion');
    });

    for (const [table, name, cols] of [
      ['customers', 'idx_customers_owner_email', '(created_by, email)'],
      ['client_transactions', 'idx_client_transactions_owner', '(created_by)'],
      ['invoices', 'idx_invoices_owner', '(created_by)'],
    ]) {
      await upgrade(`index ${name}`, async () => {
        if (await hasIndex(table, name)) return;
        await conn.query(`ALTER TABLE ${table} ADD INDEX ${name} ${cols}`);
        step(`added index ${name}`);
      });
    }

    await upgrade('account sessions', async () => {
      if (!(await column('users', 'token_version'))) {
        await conn.query('ALTER TABLE users ADD COLUMN token_version INT NOT NULL DEFAULT 0 AFTER password');
        step('added users.token_version');
      }
      if (!(await column('users', 'deleted_at'))) {
        await conn.query('ALTER TABLE users ADD COLUMN deleted_at DATETIME NULL AFTER token_version');
        step('added users.deleted_at');
      }
      // Very old databases created users without timestamps.
      if (!(await column('users', 'created_at'))) {
        await conn.query('ALTER TABLE users ADD COLUMN created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP');
        // Best guess for existing users: their earliest wallet entry.
        await conn.query(
          `UPDATE users u SET u.created_at = COALESCE(LEAST(
              COALESCE((SELECT MIN(c.created_at) FROM credit_entries c WHERE c.user_id = u.id), u.created_at),
              COALESCE((SELECT MIN(d.created_at) FROM debit_entries d WHERE d.user_id = u.id), u.created_at)), u.created_at)`);
        step('added users.created_at');
      }
      if (!(await column('users', 'updated_at'))) {
        await conn.query(
          'ALTER TABLE users ADD COLUMN updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
        step('added users.updated_at');
      }
    });

    await upgrade('loans sent through money transfers', async () => {
      for (const col of ['money_transfer_id', 'linked_debt_id']) {
        if (!(await column('debts', col))) {
          await conn.query(`ALTER TABLE debts ADD COLUMN ${col} INT NULL`);
          step(`added debts.${col}`);
        }
      }
    });

    await upgrade('loan interest type on money transfers', async () => {
      if (!(await column('money_transfers', 'interest_type'))) {
        await conn.query(
          "ALTER TABLE money_transfers ADD COLUMN interest_type ENUM('simple','compound') NOT NULL DEFAULT 'simple' AFTER interest_rate");
        step('added money_transfers.interest_type');
      }
    });

    await upgrade('invoice numbers and payments', async () => {
      if (!(await column('invoices', 'invoice_number'))) {
        await conn.query('ALTER TABLE invoices ADD COLUMN invoice_number VARCHAR(32) NULL AFTER id');
        step('added invoices.invoice_number');
      }
      if (!(await column('invoices', 'paid_transaction_id'))) {
        await conn.query('ALTER TABLE invoices ADD COLUMN paid_transaction_id INT NULL AFTER status');
        step('added invoices.paid_transaction_id');
      }
      if (!(await column('invoices', 'paid_at'))) {
        await conn.query('ALTER TABLE invoices ADD COLUMN paid_at DATE NULL AFTER paid_transaction_id');
        step('added invoices.paid_at');
      }
      // Number older invoices per user and year, in the order they were created.
      const [missing] = await conn.query(
        'SELECT id, created_by, YEAR(created_at) AS y FROM invoices WHERE invoice_number IS NULL ORDER BY id');
      for (const inv of missing) {
        const prefix = `INV-${inv.y}-`;
        const [[last]] = await conn.query(
          `SELECT MAX(CAST(SUBSTRING(invoice_number, ?) AS UNSIGNED)) AS n FROM invoices
            WHERE created_by <=> ? AND invoice_number LIKE ?`, [prefix.length + 1, inv.created_by, `${prefix}%`]);
        const next = String((Number(last.n) || 0) + 1).padStart(4, '0');
        await conn.query('UPDATE invoices SET invoice_number = ? WHERE id = ?', [`${prefix}${next}`, inv.id]);
      }
      if (missing.length) step(`numbered ${missing.length} existing invoice(s)`);
      if (!(await hasIndex('invoices', 'uniq_invoice_number'))) {
        await conn.query('ALTER TABLE invoices ADD UNIQUE KEY uniq_invoice_number (created_by, invoice_number)');
        step('added index uniq_invoice_number');
      }
    });

    // Older versions stored some passwords in plain text. Hash them so those users can
    // still sign in (sign-in only accepts bcrypt hashes).
    await upgrade('hash plain-text passwords', async () => {
      const [plain] = await conn.query("SELECT id, password FROM users WHERE password NOT LIKE '$2%'");
      for (const u of plain) {
        await conn.query('UPDATE users SET password = ? WHERE id = ?', [await bcrypt.hash(u.password, 10), u.id]);
      }
      if (plain.length) step(`hashed ${plain.length} plain-text password(s)`);
    });

    await upgrade('wallet rows for every user', async () => {
      await conn.query('INSERT IGNORE INTO wallet (user_id, balance) SELECT id, 0 FROM users');
      await conn.query('INSERT IGNORE INTO emergency_fund (user_id, balance) SELECT id, 0 FROM users');
    });

    // The old Clients page moved business money to the wallet as an 'Other' credit
    // ("Business Money Relieved - ...") and remembered it only in the browser. Record
    // those as business transfers so the same revenue cannot be transferred again.
    await upgrade('import old business transfers', async () => {
      const LEGACY = "c.category = 'Other' AND c.description LIKE 'Business Money Relieved%'";
      const [imported] = await conn.query(
        `INSERT INTO business_transfers (user_id, amount, transfer_date, credit_entry_id)
         SELECT c.user_id, c.amount, c.entry_date, c.id FROM credit_entries c
          WHERE ${LEGACY} AND NOT EXISTS (SELECT 1 FROM business_transfers b WHERE b.credit_entry_id = c.id)`);
      await conn.query(
        `UPDATE credit_entries c SET c.category = 'Business Transfer'
          WHERE ${LEGACY} AND EXISTS (SELECT 1 FROM business_transfers b WHERE b.credit_entry_id = c.id)`);
      if (imported.affectedRows) step(`imported ${imported.affectedRows} old business-to-wallet transfer(s)`);
    });

    if (demo) {
      const hash = await bcrypt.hash('Demo@1234', 10);
      for (const [name, email] of [['Demo User', 'demo@pennypilot.local'], ['Second Demo', 'demo2@pennypilot.local']]) {
        await conn.query('INSERT IGNORE INTO users (name, email, password) VALUES (?, ?, ?)', [name, email, hash]);
      }
      await conn.query('INSERT IGNORE INTO wallet (user_id, balance) SELECT id, 0 FROM users');
      await conn.query('INSERT IGNORE INTO emergency_fund (user_id, balance) SELECT id, 0 FROM users');
      step('demo users: demo@pennypilot.local and demo2@pennypilot.local (password Demo@1234)');
    }
  } finally {
    await conn.end();
  }

  log(warnings.length ? `Database is ready, with ${warnings.length} warning(s).` : 'Database is ready.');
  return { warnings };
}
