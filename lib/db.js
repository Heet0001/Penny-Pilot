// MySQL connection pool + small helpers shared by every route module.
//
// - decimalNumbers: DECIMAL columns come back as JS numbers instead of strings.
//   (With strings, `"500.00" + 100` silently becomes "500.00100".)
// - dateStrings for DATE: calendar dates come back as 'YYYY-MM-DD' strings, so they
//   never shift by a day when the server and browser are in different timezones.
import mysql from 'mysql2/promise';

export function createPool(env = process.env) {
  return mysql.createPool({
    host: env.MYSQLHOST,
    port: env.MYSQLPORT ? Number(env.MYSQLPORT) : 3306,
    user: env.MYSQLUSER,
    password: env.MYSQLPASSWORD,
    database: env.MYSQLDATABASE,
    ssl: env.MYSQLSSL === 'true' ? { rejectUnauthorized: true } : undefined,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    decimalNumbers: true,
    dateStrings: ['DATE'],
  });
}

// Runs `work(conn)` inside a transaction. Commits if it resolves, rolls back if it throws.
export async function withTransaction(pool, work) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await work(conn);
    await conn.commit();
    return result;
  } catch (err) {
    try { await conn.rollback(); } catch { /* connection may already be gone */ }
    throw err;
  } finally {
    conn.release();
  }
}
