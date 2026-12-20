// Unit tests for the pure money logic. Run with: npm test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interestBetween, debtPosition, applyPayment, daysBetween } from '../lib/debts.js';
import {
  computePayslip, salaryBreakdown, employedDaysInPeriod, previousPeriod, daysInPeriod,
} from '../lib/payroll.js';
import { initAuth, signToken, verifyToken } from '../lib/auth.js';
import { parseAmount, parseDate, round2 } from '../lib/http.js';
import { passwordProblem } from '../routes/auth.js';

const debt = (over = {}) => ({
  amount: 1000, remaining_amount: 1000, accrued_interest: 0, interest_rate: 12, interest_type: 'simple',
  start_date: '2025-01-01', interest_accrued_until: '2025-01-01', status: 'active', ...over,
});

test('daysBetween counts calendar days', () => {
  assert.equal(daysBetween('2025-01-01', '2026-01-01'), 365);
  assert.equal(daysBetween('2025-03-01', '2025-02-28'), -1);
});

test('simple interest for one year', () => {
  assert.equal(interestBetween({ principal: 1000, rate: 12, type: 'simple' }, '2025-01-01', '2026-01-01'), 120);
});

test('compound interest for one year equals the rate, two years compounds', () => {
  assert.equal(interestBetween({ principal: 1000, rate: 10, type: 'compound' }, '2025-01-01', '2026-01-01'), 100);
  assert.equal(interestBetween({ principal: 1000, rate: 10, type: 'compound' }, '2025-01-01', '2027-01-01'), 210);
});

test('no interest for zero rate or zero days', () => {
  assert.equal(interestBetween({ principal: 1000, rate: 0, type: 'simple' }, '2025-01-01', '2026-01-01'), 0);
  assert.equal(interestBetween({ principal: 1000, rate: 12, type: 'simple' }, '2025-01-01', '2025-01-01'), 0);
});

test('paying the interest does not charge it again (old double-charge bug)', () => {
  const d = debt();
  const p1 = applyPayment(d, 120, '2026-01-01');
  assert.equal(p1.interestPaid, 120);
  assert.equal(p1.principalPaid, 0);
  assert.equal(p1.remainingPrincipal, 1000);
  const after = { ...d, remaining_amount: p1.remainingPrincipal, accrued_interest: p1.remainingInterest, interest_accrued_until: p1.accruedUntil, status: p1.status };
  // Same day: only the principal is still due.
  assert.deepEqual(debtPosition(after, '2026-01-01'), { principal: 1000, interest: 0, total: 1000 });
});

test('interest accrues on the remaining principal only', () => {
  const d = debt();
  const p = applyPayment(d, 620, '2026-01-01'); // 120 interest + 500 principal
  assert.equal(p.remainingPrincipal, 500);
  const after = { ...d, remaining_amount: 500, accrued_interest: 0, interest_accrued_until: '2026-01-01', status: p.status };
  assert.equal(debtPosition(after, '2027-01-01').interest, 60); // 12% of 500
});

test('paying the full total closes the debt and stops interest', () => {
  const d = debt();
  const p = applyPayment(d, 1120, '2026-01-01');
  assert.equal(p.status, 'fully_paid');
  const closed = { ...d, remaining_amount: 0, accrued_interest: 0, status: 'fully_paid' };
  assert.deepEqual(debtPosition(closed, '2030-01-01'), { principal: 0, interest: 0, total: 0 });
  assert.ok(applyPayment(closed, 1, '2030-01-01').error);
});

test('overpaying and back-dated payments are rejected', () => {
  assert.match(applyPayment(debt(), 2000, '2026-01-01').error, /exceeds/);
  assert.match(applyPayment(debt({ interest_accrued_until: '2025-06-01' }), 10, '2025-05-01').error, /cannot be before/);
});

test('legacy members get a 60/24/16 split that adds up exactly', () => {
  const b = salaryBreakdown({ monthly_payroll: 33333.33 });
  assert.equal(round2(b.basic + b.hra + b.allowances), 33333.33);
});

test('payslip prorates by attendance and deducts PF', () => {
  const m = { basic_salary: 30000, hra: 12000, allowances: 8000, pf_percent: 12, tax_regime: 'new' };
  const full = computePayslip(m, 30, 30);
  assert.equal(full.gross_salary, 50000);
  assert.equal(full.pf_deduction, 3600);
  const half = computePayslip(m, 15, 30);
  assert.equal(half.gross_salary, 25000);
});

test('employed days in a month for mid-month joiners', () => {
  assert.equal(employedDaysInPeriod('2026-11-16', '2026-11'), 15);
  assert.equal(employedDaysInPeriod('2026-10-01', '2026-11'), 30);
  assert.equal(employedDaysInPeriod('2026-12-01', '2026-11'), 0);
  assert.equal(employedDaysInPeriod(null, '2026-02'), 28);
});

test('month helpers', () => {
  assert.equal(previousPeriod(new Date(2026, 0, 5)), '2025-12');
  assert.equal(daysInPeriod('2024-02'), 29);
});

test('login tokens: valid, tampered and expired', () => {
  initAuth({ AUTH_SECRET: 'x'.repeat(40) });
  const t = signToken({ id: 7, name: 'A', email: 'a@x.io' });
  assert.deepEqual(verifyToken(t), { id: 7, name: 'A', email: 'a@x.io', ver: 0 });
  const [payload, sig] = t.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: 1, exp: 9999999999 })).toString('base64url');
  assert.equal(verifyToken(`${forged}.${sig}`), null);
  assert.equal(verifyToken(`${payload}.${sig}x`), null);
  assert.equal(verifyToken(t, Date.now() + 8 * 24 * 3600 * 1000), null);
  assert.equal(verifyToken(JSON.stringify({ id: 1 })), null); // the old "auth header"
});

test('input validation helpers', () => {
  assert.equal(parseAmount('10.005'), 10.01);
  assert.throws(() => parseAmount('-5'));
  assert.throws(() => parseAmount('abc'));
  assert.equal(parseDate('2024-02-29'), '2024-02-29');
  assert.throws(() => parseDate('2023-02-29'));
  assert.throws(() => parseDate('29/02/2024'));
});

test('password rules match the sign-up form', () => {
  assert.equal(passwordProblem('Abc@1234'), null);
  assert.ok(passwordProblem('abc@1234'));
  assert.ok(passwordProblem('Abcd1234'));
  assert.ok(passwordProblem('Abc@12'));
});
