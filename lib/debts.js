// Debt interest math (pure functions, unit-tested in tests/debts.test.js).
//
// A debt stores:
//   remaining_amount        – principal still owed
//   accrued_interest        – interest earned up to `interest_accrued_until` but not yet paid
//   interest_accrued_until  – date up to which interest has been calculated
//
// New interest is only ever calculated from `interest_accrued_until` onwards, on the
// principal that is still owed. Each payment first settles interest, then principal,
// and moves `interest_accrued_until` to the payment date. That way interest is never
// charged twice and stops once the principal is paid off.
import { round2 } from './http.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function toUtcMs(dateStr) {
  const [y, m, d] = String(dateStr).slice(0, 10).split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

export function daysBetween(from, to) {
  return Math.round((toUtcMs(to) - toUtcMs(from)) / MS_PER_DAY);
}

// Interest that builds up between `from` and `to`.
// simple:   principal × rate × years
// compound: (principal + unpaid interest) grows yearly-compounded at `rate`
export function interestBetween({ principal, accrued = 0, rate, type }, from, to) {
  const days = daysBetween(from, to);
  if (days <= 0 || !(rate > 0) || !(principal > 0)) return 0;
  const years = days / 365;
  const r = rate / 100;
  if (type === 'compound') {
    const base = principal + accrued;
    return round2(base * (Math.pow(1 + r, years) - 1));
  }
  return round2(principal * r * years);
}

function accrualStart(debt) {
  return String(debt.interest_accrued_until || debt.start_date).slice(0, 10);
}

// What is owed on `asOf` (YYYY-MM-DD).
export function debtPosition(debt, asOf) {
  const principal = round2(Number(debt.remaining_amount ?? debt.amount));
  const accrued = round2(Number(debt.accrued_interest || 0));
  if (debt.status === 'fully_paid' || (principal <= 0 && accrued <= 0)) {
    return { principal: 0, interest: 0, total: 0 };
  }
  const extra = interestBetween(
    { principal, accrued, rate: Number(debt.interest_rate || 0), type: debt.interest_type },
    accrualStart(debt),
    asOf,
  );
  const interest = round2(accrued + extra);
  return { principal, interest, total: round2(principal + interest) };
}

// Apply a payment of `amount` on `date`. Returns the new stored state of the debt,
// or { error } if the payment is not allowed.
export function applyPayment(debt, amount, date) {
  if (debt.status === 'fully_paid') return { error: 'This debt is already fully paid' };
  if (daysBetween(accrualStart(debt), date) < 0) {
    return { error: `Payment date cannot be before ${accrualStart(debt)} (start date or last payment)` };
  }
  const pos = debtPosition(debt, date);
  const pay = round2(amount);
  if (pay <= 0) return { error: 'Amount must be greater than zero' };
  if (pay > pos.total + 0.001) {
    return { error: `Payment exceeds the total due of ₹${pos.total.toFixed(2)}`, total_due: pos.total };
  }
  const interestPaid = round2(Math.min(pay, pos.interest));
  const principalPaid = round2(pay - interestPaid);
  const remainingPrincipal = round2(Math.max(0, pos.principal - principalPaid));
  const remainingInterest = round2(Math.max(0, pos.interest - interestPaid));
  let status;
  if (remainingPrincipal <= 0.005 && remainingInterest <= 0.005) status = 'fully_paid';
  else status = 'partially_paid';
  return {
    interestPaid,
    principalPaid,
    remainingPrincipal,
    remainingInterest,
    remainingTotal: round2(remainingPrincipal + remainingInterest),
    status,
    accruedUntil: date,
  };
}
