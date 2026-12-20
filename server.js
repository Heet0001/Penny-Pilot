// Penny Pilot server: serves the static pages and the JSON API.
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { createPool } from './lib/db.js';
import { initAuthWithDatabase, requireAuth, setAuthPool } from './lib/auth.js';
import { setupDatabase } from './lib/schema.js';
import { errorMiddleware } from './lib/http.js';
import { securityHeaders, requestLogger } from './lib/security.js';
import { createAccountRouter } from './routes/account.js';
import { createAuthRouter } from './routes/auth.js';
import { createFinanceRouter } from './routes/finance.js';
import { createInvestmentsRouter } from './routes/investments.js';
import { createTransfersRouter } from './routes/transfers.js';
import { createDebtsRouter } from './routes/debts.js';
import { createClientsRouter } from './routes/clients.js';
import { createTeamRouter } from './routes/team.js';
import { createHRRouter } from './routes/hr.js';
import { createInventoryRouter } from './routes/inventory.js';
import { createNotificationsRouter } from './routes/notifications.js';
import { startReminderScheduler } from './services/reminderScheduler.js';
import { startPayrollScheduler } from './services/payrollScheduler.js';

// Environment is read lazily (when the server starts), so loading .env here is enough.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '.env') });

export function createApp(pool) {
  setAuthPool(pool);
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // correct client IPs behind Render/Railway proxies (login rate limit)
  app.use(securityHeaders());
  if (process.env.REQUEST_LOG !== 'false' && process.env.NODE_ENV !== 'test') app.use(requestLogger());
  app.use(express.json({ limit: '1mb' }));

  // ---------- Static pages ----------
  const frontend = path.join(__dirname, 'frontend');
  const pages = {
    Loginpage: 'index.html', Dashboard: 'dashboard.html', Debts: 'debts.html', Investment: 'Investments.html',
    MoneyTransfer: 'moneytransfer.html', Clients: 'clients.html', Team: 'team.html', Inventory: 'inventory.html', HR: 'hr.html',
    Profile: 'profile.html',
  };
  // Old links used a capital I; on Linux hosts that file name does not exist.
  // (Express routes ignore case, so compare the exact path.)
  app.get('/Loginpage/Index.html', (req, res, next) => (
    req.path === '/Loginpage/Index.html' ? res.redirect('/Loginpage/index.html') : next()));
  for (const dir of [...Object.keys(pages), 'utils']) {
    app.use(`/${dir}`, express.static(path.join(frontend, dir)));
  }
  const page = (dir) => (req, res) => res.sendFile(path.join(frontend, dir, pages[dir]));
  app.get('/', (req, res) => res.redirect('/Loginpage/index.html'));
  app.get('/dashboard', page('Dashboard'));
  app.get('/debts', page('Debts'));
  app.get(['/investment', '/Investment/investment.html'], page('Investment'));
  app.get(['/money-transfer', '/MoneyTransfer/money-transfer.html'], page('MoneyTransfer'));
  app.get(['/clients', '/client-management'], page('Clients'));
  app.get('/team', page('Team'));
  app.get('/inventory', page('Inventory'));
  app.get('/hr', page('HR'));
  app.get(['/profile', '/account'], page('Profile'));
  app.get('/favicon.ico', (req, res) => res.status(204).end());
  app.get('/.well-known/appspecific/com.chrome.devtools.json', (req, res) => res.status(204).end());

  app.get('/health', async (req, res) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'healthy', database: 'ok', uptime: process.uptime() });
    } catch {
      res.status(503).json({ status: 'unhealthy', database: 'unreachable' });
    }
  });

  // ---------- API ----------
  const deps = { pool, requireAuth };
  app.use(createAuthRouter(deps));
  app.use(createAccountRouter(deps));
  app.use(createFinanceRouter(deps));
  app.use(createInvestmentsRouter(deps));
  app.use(createTransfersRouter(deps));
  app.use(createDebtsRouter(deps));
  app.use(createClientsRouter(deps));
  app.use(createTeamRouter(deps));
  app.use('/api/hr', createHRRouter(deps));
  app.use('/api/inventory', createInventoryRouter(deps));
  app.use('/api/notifications', createNotificationsRouter(deps));

  app.use((req, res) => {
    res.status(404).json({ success: false, error: 'Route not found', method: req.method, url: req.originalUrl });
  });
  app.use(errorMiddleware);
  return app;
}

// Managed databases (TiDB Serverless, Aiven, ...) can take a while to wake up.
async function withRetries(label, work, attempts = 6) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (err) {
      if (attempt >= attempts) throw err;
      const wait = Math.min(2000 * attempt, 10000);
      console.warn(`${label} failed (${err.message}). Retrying in ${wait / 1000}s (${attempt}/${attempts - 1})...`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
}

async function main() {
  // 1. Create / upgrade the tables, so every deploy brings the database up to date.
  if (process.env.AUTO_DB_SETUP !== 'false') {
    try {
      await withRetries('Database setup', () => setupDatabase(process.env));
    } catch (err) {
      console.error('Database setup failed:', err.message);
      console.error('Check MYSQLHOST / MYSQLPORT / MYSQLUSER / MYSQLPASSWORD / MYSQLDATABASE / MYSQLSSL.');
      process.exit(1);
    }
  }

  // 2. Connect and load the login-token secret.
  const pool = createPool();
  try {
    await withRetries('MySQL connection', () => pool.query('SELECT 1'));
    console.log('MySQL connected successfully');
    const source = await initAuthWithDatabase(pool);
    if (source === 'database') console.log('Login secret loaded from the database (AUTH_SECRET is not set).');
  } catch (err) {
    console.error('Could not start:', err.message);
    console.error('Check MYSQLHOST / MYSQLPORT / MYSQLUSER / MYSQLPASSWORD / MYSQLDATABASE / MYSQLSSL.');
    process.exit(1);
  }

  if (process.env.DISABLE_SCHEDULERS !== 'true') {
    startReminderScheduler(pool);
    startPayrollScheduler(pool);
  }

  const app = createApp(pool);
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log(`Server running at http://localhost:${port}`);
  });

  process.on('unhandledRejection', (reason) => console.error('Unhandled rejection:', reason));
}

// Run only when started directly (tests import createApp instead).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
