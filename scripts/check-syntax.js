// Syntax-checks every JavaScript file (server and browser) with `node --check`.
// Browser scripts are not loaded by the tests, so this catches typos in them.
import { readdirSync, statSync } from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = ['lib', 'routes', 'services', 'scripts', 'tests', 'frontend'];
const files = ['server.js'];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full);
    else if (name.endsWith('.js')) files.push(path.relative(root, full));
  }
}
dirs.forEach((d) => walk(path.join(root, d)));

let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
  } catch (err) {
    failed += 1;
    console.error(`✗ ${file}\n${String(err.stderr || err.message).trim()}\n`);
  }
}
console.log(`${files.length - failed}/${files.length} files OK`);
process.exit(failed ? 1 : 0);
