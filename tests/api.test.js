// End-to-end API tests against a real MySQL database.
//
// Runs only when TEST_MYSQLDATABASE is set to a database name ending in "_test".
// THAT DATABASE IS DROPPED AND RECREATED. Connection details come from .env.
//   PowerShell:  $env:TEST_MYSQLDATABASE="penny_pilot_test"; npm test
//   bash:        TEST_MYSQLDATABASE=penny_pilot_test npm test
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mysql from 'mysql2/promise';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(root, '.env') });
const DB = process.env.TEST_MYSQLDATABASE;
const enabled = !!DB && /^[A-Za-z0-9_]+_test$/.test(DB);
const opts = { skip: enabled ? false : 'set TEST_MYSQLDATABASE=<name>_test to run API tests' };

let server;
let pool;
let base;
const today = new Date();
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const TODAY = iso(today);
const daysAgo = (n) => iso(new Date(today.getFullYear(), today.getMonth(), today.getDate() - n));
const daysAhead = (n) => daysAgo(-n);

async function call(method, url, { token, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { status: res.status, data };
}

const users = {};
async function wallet(u) { return (await call('GET', '/get-wallet-balance', { token: u.token })).data.balance; }
async function emergency(u) { return (await call('GET', '/get-emergency-fund', { token: u.token })).data.balance; }

before(async () => {
  if (!enabled) return;
  process.env.MYSQLDATABASE = DB;
  process.env.REQUEST_LOG = 'false';
  process.env.AUTH_SECRET = 'test-secret-'.padEnd(48, 'x');
  const admin = await mysql.createConnection({
    host: process.env.MYSQLHOST, port: Number(process.env.MYSQLPORT || 3306),
    user: process.env.MYSQLUSER, password: process.env.MYSQLPASSWORD,
  });
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
  await admin.end();
  execFileSync(process.execPath, [path.join(root, 'scripts', 'setup-db.js')], { env: process.env, stdio: 'pipe' });

  const { createPool } = await import('../lib/db.js');
  const { initAuth } = await import('../lib/auth.js');
  const { createApp } = await import('../server.js');
  initAuth(process.env);
  pool = createPool(process.env);
  const app = createApp(pool);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;

  for (const [key, name] of [['a', 'Alice'], ['b', 'Bob']]) {
    const email = `${key}@example.test`;
    const s = await call('POST', '/signup', { body: { name, email, password: 'Secret@123' } });
    assert.equal(s.status, 201, JSON.stringify(s.data));
    const l = await call('POST', '/signin', { body: { email, password: 'Secret@123' } });
    assert.equal(l.status, 200);
    users[key] = { ...l.data.user, token: l.data.token };
  }
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (pool) await pool.end();
});

test('auth: no token, forged token and the old JSON header are rejected', opts, async () => {
  assert.equal((await call('GET', '/get-wallet-balance/1')).status, 401);
  const old = await fetch(`${base}/get-entries?user_id=1`, { headers: { Authorization: JSON.stringify({ id: 1 }) } });
  assert.equal(old.status, 401);
  assert.equal((await call('GET', '/get-entries', { token: 'abc.def' })).status, 401);
  assert.equal((await call('POST', '/signin', { body: { email: 'a@example.test', password: 'wrong' } })).status, 401);
  assert.equal((await call('POST', '/signup', { body: { name: 'X', email: 'x@example.test', password: 'weak' } })).status, 400);
});

test('wallet: credits are added correctly (old string-concat bug) and overspending is refused', opts, async () => {
  const { a } = users;
  let r = await call('POST', '/add-credit', { token: a.token, body: { amount: 1000, category: 'Salary', entry_date: TODAY } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  r = await call('POST', '/add-credit', { token: a.token, body: { amount: 250.5, category: 'Other', entry_date: TODAY } });
  assert.equal(await wallet(a), 1250.5);
  r = await call('POST', '/add-debit', { token: a.token, body: { amount: 250.5, category: 'Food', entry_date: TODAY } });
  assert.equal(r.status, 201);
  assert.equal(await wallet(a), 1000);
  r = await call('POST', '/add-debit', { token: a.token, body: { amount: 5000, category: 'Bills', entry_date: TODAY } });
  assert.equal(r.status, 400);
  assert.equal(await wallet(a), 1000);
  // Categories owned by other modules cannot be faked from the dashboard form.
  r = await call('POST', '/add-credit', { token: a.token, body: { amount: 10, category: 'Debt Taken', entry_date: TODAY } });
  assert.equal(r.status, 400);
  // The endpoint that let the browser set any balance is gone.
  r = await call('POST', '/update-wallet', { token: a.token, body: { user_id: a.id, balance: 999999 } });
  assert.equal(r.status, 410);
  assert.equal(await wallet(a), 1000);
});

test('wallet: another user\'s id in the URL or body is ignored', opts, async () => {
  const { a, b } = users;
  const r = await call('GET', `/get-wallet-balance/${a.id}`, { token: b.token });
  assert.equal(r.data.balance, 0);
  await call('POST', '/add-credit', { token: b.token, body: { user_id: a.id, amount: 5, category: 'Other', entry_date: TODAY } });
  assert.equal(await wallet(a), 1000);
  assert.equal(await wallet(b), 5);
  const entries = await call('GET', `/get-entries?user_id=${a.id}`, { token: b.token });
  assert.equal(entries.data.entries.credit.length, 1);
});

test('emergency fund: cannot withdraw more than it holds', opts, async () => {
  const { a } = users;
  let r = await call('POST', '/add-debit', { token: a.token, body: { amount: 300, category: 'Emergency', entry_date: TODAY } });
  assert.equal(r.status, 201);
  assert.equal(await wallet(a), 700);
  assert.equal(await emergency(a), 300);
  r = await call('POST', '/add-credit', { token: a.token, body: { amount: 400, category: 'From Emergency', entry_date: TODAY } });
  assert.equal(r.status, 400);
  assert.equal(await wallet(a), 700);
  r = await call('POST', '/emergency-fund/withdraw', { token: a.token, body: { amount: 100, entry_date: TODAY } });
  assert.equal(r.status, 201);
  assert.equal(await wallet(a), 800);
  assert.equal(await emergency(a), 200);
});

test('transfers: only the recipient can accept; insufficient funds keep it pending', opts, async () => {
  const { a, b } = users;
  let r = await call('POST', '/create-money-transfer', {
    token: a.token, body: { recipient_email: 'b@example.test', amount: 100, transfer_type: 'expense', description: '<img src=x onerror=alert(1)>' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const t1 = r.data.transfer_id;
  assert.equal((await call('POST', '/respond-to-transfer', { token: a.token, body: { transfer_id: t1, response: 'accepted' } })).status, 404);
  assert.equal((await call('POST', '/respond-to-transfer', { token: b.token, body: { transfer_id: t1, response: 'hacked' } })).status, 400);
  r = await call('POST', '/respond-to-transfer', { token: b.token, body: { transfer_id: t1, response: 'accepted' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await wallet(a), 700);
  assert.equal(await wallet(b), 105);
  assert.equal((await call('POST', '/respond-to-transfer', { token: b.token, body: { transfer_id: t1, response: 'accepted' } })).status, 400);

  r = await call('POST', '/create-money-transfer', { token: a.token, body: { recipient_email: 'b@example.test', amount: 600, transfer_type: 'expense' } });
  const t2 = r.data.transfer_id;
  await call('POST', '/add-debit', { token: a.token, body: { amount: 200, category: 'Bills', entry_date: TODAY } });
  r = await call('POST', '/respond-to-transfer', { token: b.token, body: { transfer_id: t2, response: 'accepted' } });
  assert.equal(r.status, 400);
  const pending = await call('GET', '/get-pending-transfers', { token: b.token });
  assert.ok(pending.data.transfers.some((t) => t.id === t2 && t.status === 'pending'));
  assert.equal(await wallet(a), 500);
  assert.equal((await call('POST', '/respond-to-transfer', { token: b.token, body: { transfer_id: t2, response: 'rejected' } })).status, 200);
  assert.equal(await wallet(a), 500);
  assert.equal((await call('POST', '/create-money-transfer', { token: a.token, body: { recipient_email: 'a@example.test', amount: 1, transfer_type: 'expense' } })).status, 400);
});

test('investments: buy/sell move money and write ledger entries', opts, async () => {
  const { a } = users;
  let r = await call('POST', '/api/buy-stock', { token: a.token, body: { stock_name: 'tcs', buy_price: 100, quantity: 3, buy_date: TODAY } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(await wallet(a), 200);
  const id = r.data.id;
  assert.equal((await call('POST', '/api/buy-stock', { token: a.token, body: { stock_name: 'INFY', buy_price: 100, quantity: 5, buy_date: TODAY } })).status, 400);
  assert.equal((await call('POST', '/api/sell-stock', { token: a.token, body: { investment_id: id, sell_price: 120, sell_quantity: 4, sell_date: TODAY } })).status, 400);
  r = await call('POST', '/api/sell-stock', { token: a.token, body: { investment_id: id, sell_price: 120, sell_quantity: 1, sell_date: TODAY } });
  assert.equal(r.status, 200);
  assert.equal(r.data.data.profit, 20);
  assert.equal(await wallet(a), 320);
  const inv = await call('GET', '/api/get-investments', { token: a.token });
  assert.equal(inv.data.investments.length, 2);
  const entries = await call('GET', '/get-entries', { token: a.token });
  assert.ok(entries.data.entries.debit.some((e) => e.category === 'Investment' && e.amount === 300));
  assert.ok(entries.data.entries.credit.some((e) => e.category === 'Investments Relieved' && e.amount === 120));
  // dates come back as plain YYYY-MM-DD strings
  assert.match(entries.data.entries.debit[0].entry_date, /^\d{4}-\d{2}-\d{2}$/);
});

test('debts: interest is never charged twice and stops when paid', opts, async () => {
  const { b } = users;
  await call('POST', '/add-credit', { token: b.token, body: { amount: 2000, category: 'Salary', entry_date: TODAY } });
  const start = daysAgo(365);
  let r = await call('POST', '/add-debt', {
    token: b.token,
    body: { amount: 1000, interest_rate: 12, interest_type: 'simple', start_date: start, due_date: daysAhead(30), debt_type: 'given', counterparty: 'Carl' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const id = r.data.id;
  assert.equal(await wallet(b), 1105);
  let due = await call('GET', `/get-debt-due/${id}?date=${TODAY}`, { token: b.token });
  assert.equal(due.data.interest, 120);
  r = await call('POST', '/collect-debt', { token: b.token, body: { debt_id: id, amount: 120, transaction_date: TODAY } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.interest_paid, 120);
  due = await call('GET', `/get-debt-due/${id}?date=${TODAY}`, { token: b.token });
  assert.equal(due.data.total_due, 1000); // old code said 1120 again
  r = await call('POST', '/collect-debt', { token: b.token, body: { debt_id: id, amount: 1000.01, transaction_date: TODAY } });
  assert.equal(r.status, 400);
  r = await call('POST', '/collect-debt', { token: b.token, body: { debt_id: id, amount: 1000, transaction_date: TODAY } });
  assert.equal(r.data.new_status, 'fully_paid');
  assert.equal(await wallet(b), 2225);
  const list = await call('GET', '/get-debts', { token: b.token });
  const d = list.data.debts.find((x) => x.id === id);
  assert.equal(d.total_amount, 0);
  assert.equal(d.is_overdue, false);
  // Another user cannot see or pay it.
  assert.equal((await call('GET', `/get-debt-due/${id}`, { token: users.a.token })).status, 404);
  assert.equal((await call('POST', '/collect-debt', { token: users.a.token, body: { debt_id: id, amount: 1, transaction_date: TODAY } })).status, 404);
});

test('clients: totals are not multiplied, income stays in the business balance', opts, async () => {
  const { a, b } = users;
  const walletBefore = await wallet(a);
  let r = await call('POST', '/api/clients', {
    token: a.token, body: { customer_type: 'business', company_name: 'Acme', email: 'acme@corp.test', phone: '999', customer_status: 'active' },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const cid = r.data.client_id;
  // Bob may use the same client email (uniqueness is per user now).
  assert.equal((await call('POST', '/api/clients', { token: b.token, body: { customer_type: 'business', company_name: 'Acme', email: 'acme@corp.test', phone: '1' } })).status, 201);
  for (const amt of [1000, 1000]) {
    r = await call('POST', '/api/client-transactions', { token: a.token, body: { client_id: cid, transaction_type: 'income', amount: amt, description: 'Work', transaction_date: TODAY } });
    assert.equal(r.status, 201);
  }
  for (let i = 0; i < 3; i += 1) {
    await call('POST', '/api/invoices', { token: a.token, body: { client_id: cid, amount: 50, description: 'Inv', due_date: daysAhead(10), status: 'sent' } });
  }
  assert.equal(await wallet(a), walletBefore);
  r = await call('GET', '/api/clients', { token: a.token });
  const c = r.data.clients.find((x) => x.id === cid);
  assert.equal(c.revenue_collected, 2000); // old JOIN reported 6000
  assert.equal(c.pending_invoices, 3);
  assert.equal(r.data.business.available, 2000);
  const an = await call('GET', '/api/client-analytics', { token: a.token });
  assert.equal(an.data.analytics.total_revenue, 2000);
  assert.equal(an.data.analytics.total_clients, 1);

  r = await call('POST', '/api/business/transfer-to-wallet', { token: a.token, body: { amount: 1500 } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(await wallet(a), walletBefore + 1500);
  assert.equal((await call('POST', '/api/business/transfer-to-wallet', { token: a.token, body: { amount: 600 } })).status, 400);
  await call('POST', '/api/client-transactions', { token: a.token, body: { client_id: cid, transaction_type: 'expense', amount: 100, description: 'Tools', transaction_date: TODAY } });
  assert.equal((await call('GET', '/api/business/summary', { token: a.token })).data.business.available, 400);

  // Bob cannot touch Alice's client.
  assert.equal((await call('GET', `/api/client-transactions/${cid}`, { token: b.token })).status, 404);
  assert.equal((await call('DELETE', `/api/clients/${cid}`, { token: b.token })).status, 404);
  // Deleting a client with history works and keeps the business balance.
  assert.equal((await call('DELETE', `/api/clients/${cid}`, { token: a.token })).status, 200);
  assert.equal((await call('GET', '/api/business/summary', { token: a.token })).data.business.available, 400);
});

test('team & HR: no double payment, correct stats, raises keep the salary', opts, async () => {
  const { a, b } = users;
  await call('POST', '/add-credit', { token: a.token, body: { amount: 100000, category: 'Salary', entry_date: TODAY } });
  let r = await call('POST', '/api/team-members', { token: a.token, body: { name: 'Dev', role: 'Engineer', monthly_payroll: 30000 } });
  assert.equal(r.status, 201);
  const mid = r.data.team_member_id;
  const w0 = await wallet(a);
  r = await call('POST', `/api/team-members/${mid}/pay`, { token: a.token, body: {} });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.ok(r.data.amount > 0 && r.data.amount < 30000); // net after PF/tax
  assert.equal(await wallet(a), Math.round((w0 - r.data.amount) * 100) / 100);
  assert.equal((await call('POST', `/api/team-members/${mid}/pay`, { token: a.token, body: {} })).status, 409);
  const period = TODAY.slice(0, 7);
  r = await call('POST', '/api/hr/payroll/run', { token: a.token, body: { team_member_id: mid, pay_period: period, working_days: 30 } });
  assert.equal(r.status, 409);
  const stats = await call('GET', '/api/payroll-stats', { token: a.token });
  assert.equal(stats.data.stats.total_monthly_payroll, 30000);

  r = await call('POST', '/api/hr/appraisals', { token: a.token, body: { team_member_id: mid, salary_increment: 5000, rating: 4 } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const emps = await call('GET', '/api/hr/employees', { token: a.token });
  const m = emps.data.employees.find((e) => e.id === mid);
  assert.equal(m.monthly_payroll, 35000); // old code collapsed it to 5000
  assert.equal(m.basic_salary, 23000);

  // Bob cannot write attendance / appraisals for Alice's employee.
  assert.equal((await call('POST', '/api/hr/attendance', { token: b.token, body: { team_member_id: mid, attendance_date: TODAY, status: 'present' } })).status, 404);
  assert.equal((await call('POST', '/api/hr/appraisals', { token: b.token, body: { team_member_id: mid, salary_increment: 1 } })).status, 404);
});

test('month-end payroll: pays last month, prorates new joiners, never twice', opts, async () => {
  const { b } = users;
  const { runPayrollTick } = await import('../services/payrollScheduler.js');
  await call('POST', '/add-credit', { token: b.token, body: { amount: 200000, category: 'Salary', entry_date: TODAY } });
  const mk = async (name, joining_date) => (await call('POST', '/api/hr/employees', {
    token: b.token, body: { name, role: 'Staff', basic_salary: 18000, hra: 7200, allowances: 4800, joining_date },
  })).data.employee_id;
  const full = await mk('Full Month', '2026-10-01');
  const half = await mk('Half Month', '2026-11-16');
  const later = await mk('Joined Later', '2026-12-05');

  const now = new Date(2026, 11, 1, 10, 0, 0); // 1 Dec 2026 → pays November
  await runPayrollTick(pool, now);
  const slips = (await call('GET', '/api/hr/payslips?pay_period=2026-11', { token: b.token })).data.payslips;
  const byId = Object.fromEntries(slips.map((s) => [s.team_member_id, s]));
  assert.equal(byId[full].days_present, 30);
  assert.equal(byId[half].days_present, 15);
  assert.equal(byId[half].gross_salary, 15000);
  assert.equal(byId[later], undefined);
  const w = await wallet(b);
  await runPayrollTick(pool, now);
  assert.equal(await wallet(b), w);
});

test('inventory: products of other users cannot be ordered; PO receive pays from wallet', opts, async () => {
  const { a, b } = users;
  const sup = (await call('POST', '/api/inventory/suppliers', { token: a.token, body: { name: 'Sup' } })).data.supplier_id;
  const pa = (await call('POST', '/api/inventory/products', { token: a.token, body: { name: 'Pen', cost_price: 10, quantity_in_stock: 5 } })).data.product_id;
  const pb = (await call('POST', '/api/inventory/products', { token: b.token, body: { name: 'Bob item' } })).data.product_id;
  let r = await call('POST', '/api/inventory/purchase-orders', { token: a.token, body: { supplier_id: sup, items: [{ product_id: pb, quantity: 1, unit_price: 1 }] } });
  assert.equal(r.status, 400);
  r = await call('POST', '/api/inventory/purchase-orders', { token: a.token, body: { supplier_id: sup, items: [{ product_id: pa, quantity: 10, unit_price: 2.5 }] } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const po = r.data.purchase_order_id;
  assert.equal((await call('PUT', `/api/inventory/purchase-orders/${po}/receive`, { token: a.token })).status, 400);
  await call('PUT', `/api/inventory/purchase-orders/${po}/approve`, { token: a.token });
  const w0 = await wallet(a);
  r = await call('PUT', `/api/inventory/purchase-orders/${po}/receive`, { token: a.token });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await wallet(a), w0 - 25);
  const prods = (await call('GET', '/api/inventory/products', { token: a.token })).data.products;
  assert.equal(prods.find((p) => p.id === pa).quantity_in_stock, 15);
  r = await call('POST', `/api/inventory/products/${pa}/adjust-stock`, { token: a.token, body: { delta: -20, reason: 'sale' } });
  assert.equal(r.status, 400);
});

test('pages are served, including the old capitalised login URL', opts, async () => {
  for (const url of ['/Loginpage/index.html', '/Dashboard/dashboard.html', '/money-transfer', '/utils/auth.js']) {
    const res = await fetch(base + url);
    assert.equal(res.status, 200, url);
  }
  const res = await fetch(`${base}/Loginpage/Index.html`, { redirect: 'manual' });
  assert.equal(res.status, 302);
});

test('startup: database setup is repeatable and the stored login secret survives restarts', opts, async () => {
  const { setupDatabase } = await import('../lib/schema.js');
  const { initAuth, initAuthWithDatabase, signToken, verifyToken } = await import('../lib/auth.js');
  const again = await setupDatabase(process.env, { log: () => {} });
  assert.deepEqual(again.warnings, []);

  const noSecret = { ...process.env, AUTH_SECRET: '' };
  try {
    assert.equal(await initAuthWithDatabase(pool, noSecret), 'database');
    const token = signToken({ id: users.a.id, name: 'A', email: 'a@example.test' });
    // A "restart": the secret is loaded again from the database and old tokens still work.
    initAuth({ AUTH_SECRET: 'some-other-secret-'.padEnd(40, 'y') });
    assert.equal(verifyToken(token), null);
    assert.equal(await initAuthWithDatabase(pool, noSecret), 'database');
    assert.equal(verifyToken(token)?.id, users.a.id);
  } finally {
    initAuth(process.env);
  }
});

test('loans sent as transfers: linked debts, borrower repays, lender is credited', opts, async () => {
  const { a, b } = users;
  await call('POST', '/add-credit', { token: a.token, body: { amount: 1000, category: 'Salary', entry_date: TODAY } });
  const a0 = await wallet(a);
  const b0 = await wallet(b);
  let r = await call('POST', '/create-money-transfer', {
    token: a.token,
    body: { recipient_email: "b@example.test", amount: 300, transfer_type: "debt", description: "Rent help", debt_details: { due_date: daysAhead(30), interest_rate: 0, interest_type: "compound" } },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  r = await call('POST', '/respond-to-transfer', { token: b.token, body: { transfer_id: r.data.transfer_id, response: 'accepted' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await wallet(a), a0 - 300);
  assert.equal(await wallet(b), b0 + 300);

  const lender = (await call('GET', '/get-debts', { token: a.token })).data.debts.find((d) => d.id === r.data.lender_debt_id);
  const borrower = (await call('GET', '/get-debts', { token: b.token })).data.debts.find((d) => d.id === r.data.borrower_debt_id);
  assert.equal(lender.debt_type, 'given');
  assert.equal(borrower.debt_type, 'received');
  assert.equal(lender.linked_debt_id, borrower.id);
  assert.equal(borrower.interest_type, "compound");

  // The lender cannot record a collection; the borrower repays.
  assert.equal((await call('POST', '/collect-debt', { token: a.token, body: { debt_id: lender.id, amount: 100, transaction_date: TODAY } })).status, 400);
  r = await call('POST', '/collect-debt', { token: b.token, body: { debt_id: borrower.id, amount: 100, transaction_date: TODAY } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await wallet(b), b0 + 200);
  assert.equal(await wallet(a), a0 - 200);
  r = await call('POST', '/collect-debt', { token: b.token, body: { debt_id: borrower.id, amount: 200, transaction_date: TODAY } });
  assert.equal(r.data.new_status, 'fully_paid');
  const lenderAfter = (await call('GET', '/get-debts', { token: a.token })).data.debts.find((d) => d.id === lender.id);
  assert.equal(lenderAfter.status, 'fully_paid');
  assert.equal(await wallet(a), a0);
  const notes = (await call('GET', '/api/notifications', { token: a.token })).data.notifications;
  assert.ok(notes.some((n) => /repaid/.test(n.title)));
});

test('invoices: numbered, paid records income, unpaid removes it, overdue is automatic', opts, async () => {
  const { a } = users;
  let r = await call('POST', '/api/clients', {
    token: a.token,
    body: { customer_type: 'individual', first_name: 'Inv', last_name: 'Client', email: 'inv@example.test', phone: '9000000000' },
  });
  const clientId = r.data.client_id;
  const avail = async () => (await call('GET', '/api/business/summary', { token: a.token })).data.business.available;

  r = await call('POST', '/api/invoices', { token: a.token, body: { client_id: clientId, amount: 500, description: 'Design', due_date: daysAhead(10) } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.match(r.data.invoice_number, /^INV-\d{4}-\d{4}$/);
  const inv = r.data.invoice_id;
  const second = await call('POST', '/api/invoices', { token: a.token, body: { client_id: clientId, amount: 50, description: 'Extra', due_date: daysAhead(10) } });
  assert.notEqual(second.data.invoice_number, r.data.invoice_number);

  const before = await avail();
  r = await call('PUT', `/api/invoices/${inv}/status`, { token: a.token, body: { status: 'paid' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(await avail(), before + 500);
  const tx = (await call('GET', `/api/client-transactions/${clientId}`, { token: a.token })).data.transactions;
  assert.ok(tx.some((t) => t.transaction_type === 'income' && Number(t.amount) === 500 && /invoice/i.test(t.description)));

  r = await call('PUT', `/api/invoices/${inv}/status`, { token: a.token, body: { status: 'sent' } });
  assert.equal(await avail(), before);

  // Once the payment has been moved to the wallet, it cannot be "unpaid" again.
  await call('PUT', `/api/invoices/${inv}/status`, { token: a.token, body: { status: 'paid' } });
  await call('POST', '/api/business/transfer-to-wallet', { token: a.token, body: { amount: await avail() } });
  r = await call('PUT', `/api/invoices/${inv}/status`, { token: a.token, body: { status: 'draft' } });
  assert.equal(r.status, 400);

  r = await call('POST', '/api/invoices', { token: a.token, body: { client_id: clientId, amount: 70, description: 'Late', due_date: daysAgo(2), status: 'sent' } });
  const list = (await call('GET', `/api/invoices/${clientId}`, { token: a.token })).data.invoices;
  assert.equal(list.find((i) => i.id === r.data.invoice_id).status, 'overdue');
});

test('account: profile, password change signs out other sessions, export, delete', opts, async () => {
  const email = 'c@example.test';
  assert.equal((await call('POST', '/signup', { body: { name: 'Carol', email, password: 'Secret@123' } })).status, 201);
  const login = async (e, p) => call('POST', '/signin', { body: { email: e, password: p } });
  const first = (await login(email, 'Secret@123')).data.token;
  const second = (await login(email, 'Secret@123')).data.token;

  // Profile: name change needs no password; email change does.
  let r = await call('PUT', '/api/account/profile', { token: first, body: { name: 'Carol K', email } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await call('GET', '/api/me', { token: second })).data.user.name, 'Carol K');
  r = await call('PUT', '/api/account/profile', { token: first, body: { name: 'Carol K', email: 'a@example.test', current_password: 'Secret@123' } });
  assert.equal(r.status, 400, 'email already used by Alice');
  r = await call('PUT', '/api/account/profile', { token: first, body: { name: 'Carol K', email: 'carol@example.test' } });
  assert.equal(r.status, 400, 'email change without password');

  // Password change: wrong current password refused; success signs out other sessions.
  r = await call('PUT', '/api/account/password', { token: first, body: { current_password: 'nope', new_password: 'Better#456' } });
  assert.equal(r.status, 400);
  r = await call('PUT', '/api/account/password', { token: first, body: { current_password: 'Secret@123', new_password: 'Better#456' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const fresh = r.data.token;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await call('GET', '/api/me', { token: second })).status, 401, 'old session is signed out');
  assert.equal((await call('GET', '/api/me', { token: fresh })).status, 200, 'this session continues');
  assert.equal((await login(email, 'Secret@123')).status, 401);
  assert.equal((await login(email, 'Better#456')).status, 200);

  // Log out everywhere.
  r = await call('POST', '/api/account/logout-everywhere', { token: fresh });
  assert.equal(r.status, 200);
  assert.equal((await call('GET', '/api/me', { token: fresh })).status, 401);
  const current = r.data.token;

  // Export contains own data only.
  await call('POST', '/add-credit', { token: current, body: { amount: 50, category: 'Salary', entry_date: TODAY } });
  r = await call('GET', '/api/account/export', { token: current });
  assert.equal(r.status, 200);
  assert.equal(r.data.account.email, email);
  assert.equal(r.data.credit_entries.length, 1);
  assert.ok(!('password' in r.data.account));

  // Delete: needs password and DELETE; afterwards the token and login stop working
  // and the email can be used again.
  assert.equal((await call('DELETE', '/api/account', { token: current, body: { password: 'Better#456' } })).status, 400);
  r = await call('DELETE', '/api/account', { token: current, body: { password: 'Better#456', confirm: 'DELETE' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await call('GET', '/api/me', { token: current })).status, 401);
  assert.equal((await login(email, 'Better#456')).status, 401);
  assert.equal((await call('POST', '/signup', { body: { name: 'Carol again', email, password: 'Secret@123' } })).status, 201);
});

test('security headers are sent on pages and API responses', opts, async () => {
  for (const url of ['/Loginpage/index.html', '/health']) {
    const res = await fetch(base + url);
    assert.match(res.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
  }
  const api = await fetch(base + '/health');
  assert.equal(api.headers.get('cache-control'), 'no-store');
  assert.equal((await fetch(base + '/Profile/profile.html')).status, 200);
});
