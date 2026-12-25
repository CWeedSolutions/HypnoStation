import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');
const testsDir = path.join(rootDir, 'tests');

if (!fs.existsSync(testsDir)) {
  console.error(`Tests directory not found: ${testsDir}`);
  process.exit(1);
}

const testFiles = fs
  .readdirSync(testsDir, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith('.test.js'))
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b));

if (testFiles.length === 0) {
  console.error('No *.test.js files found in tests/.');
  process.exit(1);
}

console.log(`Running ${testFiles.length} test suite(s)...\n`);

const results = [];
const suiteStart = Date.now();

for (const file of testFiles) {
  const fullPath = path.join(testsDir, file);
  const start = Date.now();
  const proc = spawnSync(process.execPath, [fullPath], {
    cwd: rootDir,
    stdio: 'inherit',
    windowsHide: true,
    env: process.env,
  });
  const elapsedMs = Date.now() - start;
  const ok = proc.status === 0 && !proc.error;
  results.push({
    file,
    ok,
    status: proc.status,
    signal: proc.signal,
    error: proc.error ? proc.error.message : null,
    elapsedMs,
  });
}

const totalMs = Date.now() - suiteStart;
const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;

console.log('\n=== Test Summary ===');
for (const r of results) {
  const mark = r.ok ? 'PASS' : 'FAIL';
  const detail = r.ok
    ? ''
    : r.error
      ? ` (${r.error})`
      : r.signal
        ? ` (signal ${r.signal})`
        : ` (exit ${r.status})`;
  console.log(`  [${mark}] ${r.file} (${r.elapsedMs} ms)${detail}`);
}
console.log(`\nTotal: ${results.length} | Passed: ${passed} | Failed: ${failed} | Duration: ${totalMs} ms`);

process.exit(failed > 0 ? 1 : 0);
