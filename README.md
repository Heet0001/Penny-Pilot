# Penny Pilot

Personal and small-business finance manager. It runs on Node.js (Express) with MySQL.

It covers:
- the wallet and emergency fund;
- money transfers between users;
- debts with interest;
- stock investments;
- clients with invoices and a business balance;
- team payroll, HR and inventory.

## Setup

You need Node.js 18.17 or newer and MySQL 8.

```bash
npm install
cp .env.example .env          # then fill in the MySQL settings and AUTH_SECRET
npm run db:setup -- --demo    # creates/updates the database; --demo adds two demo logins
npm start                     # http://localhost:3000
```

The demo logins are `demo@pennypilot.local` and `demo2@pennypilot.local`. Both use the password `Demo@1234`.
`npm run db:seed` fills the demo account with sample data.

`npm run db:setup` is safe to run more than once. It creates missing tables and updates old ones to the current schema. It also hashes any plain-text passwords and gives every user a wallet. Run it after pulling a new version.

### Environment variables

| Variable | Purpose |
| --- | --- |
| `MYSQLHOST`, `MYSQLPORT`, `MYSQLUSER`, `MYSQLPASSWORD`, `MYSQLDATABASE`, `MYSQLSSL` | Database connection |
| `AUTH_SECRET` | Signs login tokens. Use 32 or more random characters. If it is missing in development, a random secret is used and every restart logs users out. The server refuses to start in production without it. |
| `ALPHA_VANTAGE_API_KEY` | Live stock prices. Without it, prices are simulated. |
| `PORT` | Defaults to 3000 |
| `DISABLE_SCHEDULERS` | `true` turns off the hourly reminder job and the month-end payroll job |

## How the money works

- **The server holds all balances.** The browser only shows them. Every change runs in a database transaction and writes a ledger row (`credit_entries` / `debit_entries`). A payment the balance cannot cover is refused.
- **Login** uses a signed token that lasts 7 days and is sent as `Authorization: Bearer …`. The user always comes from the token, so a user id in a URL cannot open another user's data.
- **Emergency fund**:
  - A debit with the category *Emergency* moves money from the wallet into the fund.
  - A credit with the category *From Emergency* moves it back.
- **Transfers** stay *pending* until the recipient accepts or rejects them. Money moves only when the transfer is accepted and the sender can still afford it.
- **Debts**:
  - Interest is simple or compound and builds up daily from the start date.
  - A payment settles the interest first, then the principal.
  - Interest is never charged twice.
- **Clients / business balance**:
  - Client income and expenses stay in a separate business balance:
    *available = income − expenses − money already transferred*.
  - *Transfer to wallet* moves money out of it. Each transfer is recorded in `business_transfers`.
- **Payroll**:
  - Members are paid after a month ends. The amount is prorated from their joining date.
  - A member can also be paid by hand from the Team page.
  - The `payslips` table allows only one payslip per member per month, so no one is paid twice.
  - If the wallet is short, the payment is skipped and a notification is raised.

## Project layout

```
server.js              createApp(pool): pages, routers, error handling; starts the server and schedulers
lib/                   db pool + transactions, auth tokens, input validation, ledger, debt maths, payroll maths, stock prices
routes/                auth, finance (wallet/emergency), investments, transfers, debts, clients, team, hr, inventory, notifications
services/              reminderScheduler (due-date notifications), payrollScheduler (month-end pay)
scripts/setup-db.js    create/update the database
scripts/seed_demo_data.js
penny_pilot_unified.sql  full schema (re-runnable)
frontend/              static pages; frontend/utils/auth.js guards every page and adds the token to API calls
tests/                 unit tests and API tests
```

## Tests

```bash
npm test                                        # unit tests
TEST_MYSQLDATABASE=penny_pilot_test npm test    # also runs the API tests
```

The API tests delete and recreate the database named in `TEST_MYSQLDATABASE`. That name must end in `_test`, so a real database is never wiped. The tests use the same MySQL host and user as `.env`.

## Deployment

The backend is a normal Node server: run `npm start` and set the environment variables. `vercel.json` only serves the static `frontend/` folder and does not run the API. Use a Node host (Render, Railway and similar) for the full app.
