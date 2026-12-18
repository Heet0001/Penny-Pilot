// Creates or upgrades the Penny Pilot database described in .env.
//
//   npm run db:setup            create missing tables + upgrade an older database
//   npm run db:setup -- --demo  also create two demo users (see README)
//
// The server runs the same setup automatically when it starts, so this is only
// needed to prepare a database by hand (or to add the demo users).
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import { setupDatabase } from '../lib/schema.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
dotenv.config({ path: path.join(root, '.env') });

try {
  const { warnings } = await setupDatabase(process.env, { demo: process.argv.includes('--demo') });
  if (warnings.length) process.exitCode = 1;
} catch (err) {
  console.error('Database setup failed:', err.message);
  process.exit(1);
}
