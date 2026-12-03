#!/usr/bin/env node
/**
 * Safe production database deploy.
 *
 * Runs `prisma migrate deploy`. It never uses `db push` and never accepts data loss.
 *
 * One-time baseline: a database created earlier with `db push` has tables but no
 * `_prisma_migrations` history, so `migrate deploy` stops with error P3005. In that
 * case this script checks that the live database already matches `schema.prisma`
 * exactly (CI separately guarantees that schema.prisma matches the migrations).
 *   - If it matches, every existing migration is recorded as already applied,
 *     then `migrate deploy` runs normally.
 *   - If it does not match, the script stops and prints the difference. Nothing is
 *     changed, the deploy fails, and the previous version keeps running.
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const backendDir = path.resolve(__dirname, '..');
const schemaPath = path.join(backendDir, 'prisma', 'schema.prisma');
const migrationsDir = path.join(backendDir, 'prisma', 'migrations');

function prisma(args, { capture = false } = {}) {
  const result = spawnSync('npx', ['--no-install', 'prisma', ...args], {
    cwd: backendDir,
    env: process.env,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  return {
    status: result.status ?? 1,
    output: capture ? `${result.stdout || ''}${result.stderr || ''}` : '',
  };
}

function fail(message) {
  console.error(`\n[migrate-deploy] ${message}\n`);
  process.exit(1);
}

if (!process.env.DATABASE_URL) {
  fail('DATABASE_URL is not set. Refusing to continue.');
}

console.log('[migrate-deploy] Applying migrations with `prisma migrate deploy`...');
const first = prisma(['migrate', 'deploy'], { capture: true });
process.stdout.write(first.output);

if (first.status === 0) {
  console.log('[migrate-deploy] Database is up to date.');
  process.exit(0);
}

if (!first.output.includes('P3005')) {
  fail('`prisma migrate deploy` failed (see output above). No changes were forced.');
}

// P3005: the database has tables but no migration history (it was created with `db push`).
console.log('[migrate-deploy] Existing database without migration history detected (P3005).');
console.log('[migrate-deploy] Checking that it matches schema.prisma exactly before baselining...');

const diff = prisma(
  [
    'migrate', 'diff',
    '--from-url', process.env.DATABASE_URL,
    '--to-schema-datamodel', schemaPath,
    '--exit-code',
  ],
  { capture: true },
);

if (diff.status === 1) {
  fail(`Could not compare the database with schema.prisma:\n${diff.output}`);
}
if (diff.status === 2) {
  fail(
    'The live database does NOT match schema.prisma, so it is not safe to baseline automatically.\n' +
      'Difference (database -> schema):\n' +
      `${diff.output}\n` +
      'Nothing was changed. Review this difference and baseline manually.',
  );
}

const migrations = fs
  .readdirSync(migrationsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => fs.existsSync(path.join(migrationsDir, name, 'migration.sql')))
  .sort();

console.log(`[migrate-deploy] Database matches. Recording ${migrations.length} existing migrations as applied.`);
for (const name of migrations) {
  const resolved = prisma(['migrate', 'resolve', '--applied', name]);
  if (resolved.status !== 0) {
    fail(`Could not record migration ${name} as applied.`);
  }
}

console.log('[migrate-deploy] Baseline complete. Running `prisma migrate deploy` again...');
const second = prisma(['migrate', 'deploy']);
if (second.status !== 0) {
  fail('`prisma migrate deploy` failed after baselining.');
}
console.log('[migrate-deploy] Database is up to date.');
