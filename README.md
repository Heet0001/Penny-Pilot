# Penny Pilot

Personal and small-business finance manager. It runs on Node.js (Express) with MySQL.

It covers:
- the wallet and emergency fund;
- money transfers between users, including loans;
- debts with interest;
- stock investments;
- clients with numbered invoices and a business balance;
- team payroll, HR and inventory;
- a Profile page for the name, email, password, sign-out everywhere, data export and account deletion.

Every page shares one sidebar, has a light and a dark theme (the button at the bottom of the sidebar), and gets a menu button on phones.

## Setup

You need Node.js 18.17 or newer and MySQL 8.

```bash
npm install
cp .env.example .env          # then fill in the MySQL settings
npm start                     # http://localhost:3000
```

`npm start` creates and upgrades the database tables by itself before the server starts.
To add two demo logins, run `npm run db:setup -- --demo` once.

The demo logins are `demo@pennypilot.local` and `demo2@pennypilot.local`. Both use the password `Demo@1234`.
`npm run db:seed` fills the demo account with sample data.

The setup is safe to repeat. It creates missing tables, upgrades old ones, hashes any plain-text passwords and gives every user a wallet. If one upgrade step fails, the error is logged and the remaining steps still run.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `MYSQLHOST`, `MYSQLPORT`, `MYSQLUSER`, `MYSQLPASSWORD`, `MYSQLDATABASE`, `MYSQLSSL` | Database connection |
| `AUTH_SECRET` | Optional. Signs login tokens (32+ random characters). If it is not set, the server creates a secret once and keeps it in the `app_settings` table, so logins survive restarts. |
| `ALPHA_VANTAGE_API_KEY` | Live stock prices. Without it, prices are simulated. |
| `PORT` | Defaults to 3000 |
| `DISABLE_SCHEDULERS` | `true` turns off the hourly reminder job and the month-end payroll job |
| `AUTO_DB_SETUP` | `false` skips the automatic database setup at startup |
| `REQUEST_LOG` | `false` turns off the one-line log of each API call (method, path, status, time, user id) |

## How the money works

- **The server holds all balances.** The browser only shows them. Every change runs in a database transaction and writes a ledger row (`credit_entries` / `debit_entries`). A payment the balance cannot cover is refused.
- **Login** uses a signed token that lasts 7 days and is sent as `Authorization: Bearer …`. The user always comes from the token, so a user id in a URL cannot open another user's data.
- **Emergency fund**:
  - A debit with the category *Emergency* moves money from the wallet into the fund.
  - A credit with the category *From Emergency* moves it back.
- **Transfers** stay *pending* until the recipient accepts or rejects them. Money moves only when the transfer is accepted and the sender can still afford it. Both sides get a notification.
- **Loans between users**: a transfer of type *debt* is a loan. When it is accepted, the lender gets a "given" debt and the borrower a "received" debt, linked to each other. The borrower repays from the Debts page; the payment leaves the borrower's wallet, reaches the lender's wallet and updates both debts. The lender cannot mark a linked loan as collected by hand.
- **Debts**:
  - Interest is simple or compound and builds up daily from the start date.
  - A payment settles the interest first, then the principal.
  - Interest is never charged twice.
- **Clients / business balance**:
  - Client income and expenses stay in a separate business balance:
    *available = income − expenses − money already transferred*.
  - *Transfer to wallet* moves money out of it. Each transfer is recorded in `business_transfers`.
  - Invoices are numbered per user and year (`INV-2026-0001`). Marking an invoice *paid* records the client income; setting it back removes that income again (refused if the money was already moved to the wallet). A *sent* invoice past its due date becomes *overdue* by itself.
- **Payroll**:
  - Members are paid after a month ends. The amount is prorated from their joining date.
  - A member can also be paid by hand from the Team page.
  - The `payslips` table allows only one payslip per member per month, so no one is paid twice.
  - If the wallet is short, the payment is skipped and a notification is raised.
- **Sessions**: changing the password or pressing *Sign out everywhere* ends every other login at once. A deleted account is anonymised and can no longer sign in; its email can be used for a new account.
- **Security headers**: every response carries a content security policy (scripts only from this site, jsDelivr and cdnjs), `nosniff`, `X-Frame-Options: DENY` and a strict referrer policy; HSTS is added in production.

## Project layout

```
server.js              createApp(pool): pages, routers, error handling; starts the server and schedulers
lib/                   db pool + transactions, auth tokens, schema setup, security headers, input validation, ledger, notifications, debt maths, payroll maths, stock prices
routes/                auth, account (profile/password/export/delete), finance (wallet/emergency), investments, transfers, debts, clients, team, hr, inventory, notifications
services/              reminderScheduler (due-date notifications), payrollScheduler (month-end pay)
scripts/setup-db.js    create/update the database
scripts/check-syntax.js  `npm run check`: syntax check of every JS file
scripts/seed_demo_data.js
penny_pilot_unified.sql  full schema (re-runnable)
frontend/              static pages; utils/auth.js guards every page and adds the token to API calls,
                       utils/layout.js draws the shared sidebar, phone menu and theme switch
tests/                 unit tests and API tests
```

## Tests

```bash
npm test                                        # unit tests
TEST_MYSQLDATABASE=penny_pilot_test npm test    # also runs the API tests
```

The API tests delete and recreate the database named in `TEST_MYSQLDATABASE`. That name must end in `_test`, so a real database is never wiped. The tests use the same MySQL host and user as `.env`.

GitHub Actions (`.github/workflows/ci.yml`) runs the syntax check, all tests against MySQL 8 and a server start check on Node 20 and 22 for every push and pull request.

## Deployment

The backend is a normal Node server. On Render, use build command `npm install` and start command `npm start`, and set the `MYSQL...` variables. Each deploy upgrades the database by itself, and the server retries the database connection for about 30 seconds while a sleeping managed database wakes up. `vercel.json` only serves the static `frontend/` folder and does not run the API. Use a Node host (Render, Railway and similar) for the full app.
