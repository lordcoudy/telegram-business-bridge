import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createNonceStore } from '../vps/gateway-auth.mjs';
import { openSqlite } from '../vps/sqlite.mjs';

test('nonce schema migration preserves replay evidence from an initialized database', async t => {
  const priorMigrations = await mkdtemp(join(tmpdir(), 'bridge-prior-migrations-'));
  t.after(() => rm(priorMigrations, { recursive: true, force: true }));
  const directory = new URL('../drizzle/', import.meta.url);
  const baseline = '0000_bridge.sql';
  await copyFile(new URL(baseline, directory), join(priorMigrations, baseline));

  const db = openSqlite();
  t.after(() => db.close());
  assert.equal(db.migrate(priorMigrations), 1);
  await db.prepare('CREATE TABLE vps_gateway_nonce (nonce TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL)').run();
  const nonce = 'fixture_nonce_before_upgrade';
  const store = createNonceStore(db);
  assert.equal(await store.claim(nonce, 10), true);

  assert.equal(db.migrate(fileURLToPath(directory)), 2);
  assert.equal(await store.claim(nonce, 20), false);
  assert.equal(await store.claim('fixture_nonce_after_upgrade', 30), true);
  const row = await db.prepare('SELECT claimed_at FROM vps_gateway_nonce WHERE nonce=?').bind(nonce).first();
  assert.equal(row.claimed_at, 10);
});
