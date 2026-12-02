import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { open as decryptToken } from '../lib/vault.mjs';
import { openSqlite } from '../vps/sqlite.mjs';

const command = promisify(execFile);
const initializer = fileURLToPath(new URL('../vps/init-state.mjs', import.meta.url));
const token = '123456789:PUBLIC_TEST_TOKEN_NOT_A_CREDENTIAL';

async function fixture(t, { activated = false } = {}) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'telegram-fresh-install-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const master = Buffer.alloc(32, 27).toString('base64url');
  const manifestPath = join(directory, 'configuration.json');
  const databasePath = join(directory, 'data.sqlite');
  const ownerId = 'test-owner';
  const credentials = { master: join(directory, 'master.key'), gatewayKey: join(directory, 'gateway.key') };
  const tokenPath = join(directory, 'token.txt');
  const write = (path, data) => writeFile(path, data, { mode: 0o600 });
  await write(credentials.master, `${master}\n`);
  await write(credentials.gatewayKey, Buffer.alloc(32, 42));
  await write(tokenPath, `${token}\r\n`);
  await write(manifestPath, JSON.stringify({
    ownerId, ownerEmail: 'owner@example.test', audience: 'https://bridge.example.test',
    origin: 'https://fixture.chatgpt.site', databasePath, credentials, activated,
    transportMode: 'loopback-http',
  }));
  const init = (...args) => command(process.execPath, [initializer, manifestPath, ...args]);
  return { directory, master, databasePath, ownerId, tokenPath, init, write };
}

async function assertRefused(f, ...args) {
  await assert.rejects(f.init(...args), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /telegram_vps_init_failed/);
    assert.ok(!error.stderr.includes(token));
    return true;
  });
  assert.ok(!(await readdir(f.directory)).some(name => name.startsWith('.telegram-init-')));
}

test('initializes an empty private database and explicitly pauses the receiver', async t => {
  const f = await fixture(t);
  const { stdout } = await f.init();
  const result = JSON.parse(stdout);
  const migrationFiles = await readdir(new URL('../drizzle/', import.meta.url));
  assert.deepEqual(result, {
    initialized: true, configured: false, receiverPaused: true,
    migrations: migrationFiles.filter(name => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)).length,
  });
  assert.equal((await stat(f.databasePath)).mode & 0o777, 0o600);

  const db = openSqlite(f.databasePath, { readOnly: true });
  try {
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM vps_schema_migrations').first('n'), result.migrations);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM vps_gateway_nonce').first('n'), 0);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM telegram_credentials').first('n'), 0);
    assert.equal(await db.prepare('SELECT COUNT(*) AS n FROM telegram_send_state').first('n'), 0);
    assert.deepEqual(await db.prepare('SELECT user_id, enabled, paused_reason FROM telegram_poll_state').first(), {
      user_id: f.ownerId, enabled: 0, paused_reason: 'owner_paused',
    });
  } finally {
    db.close();
  }
});

test('encrypts a supplied token for the configured owner without printing or storing plaintext', async t => {
  const f = await fixture(t);
  const { stdout, stderr } = await f.init(f.tokenPath);
  assert.equal(JSON.parse(stdout).configured, true);
  assert.ok(!`${stdout}${stderr}`.includes(token));
  assert.ok(!(await readFile(f.databasePath)).includes(Buffer.from(token)));

  const db = openSqlite(f.databasePath, { readOnly: true });
  try {
    const record = await db.prepare('SELECT * FROM telegram_credentials').first();
    assert.equal(record.user_id, f.ownerId);
    assert.equal(await decryptToken(f.master, f.ownerId, record), token);
    await assert.rejects(decryptToken(f.master, 'other-owner', record));
  } finally {
    db.close();
  }
});

test('rejects unsafe token files, and leaves the destination absent', async t => {
  const f = await fixture(t);
  const symlinkPath = join(f.directory, 'token-link');
  const publicPath = join(f.directory, 'public-token');
  const oversizedPath = join(f.directory, 'oversized-token');
  const invalidPath = join(f.directory, 'invalid-token');
  const directoryLink = join(f.directory, 'directory-link');
  const folder = join(f.directory, 'folder');
  await mkdir(folder, { mode: 0o700 });
  await symlink(f.tokenPath, symlinkPath);
  await symlink(f.directory, directoryLink);
  await f.write(publicPath, token);
  await chmod(publicPath, 0o644);
  await f.write(oversizedPath, 'a'.repeat(512));
  await f.write(invalidPath, `${token}\n${token}`);
  for (const path of [symlinkPath, join(directoryLink, 'token.txt'), publicPath, oversizedPath, invalidPath, folder, 'token.txt']) {
    await assertRefused(f, path);
    await assert.rejects(stat(f.databasePath), { code: 'ENOENT' });
  }
});

test('requires an inactive configuration and refuses to replace an existing database', async t => {
  const active = await fixture(t, { activated: true });
  await assertRefused(active);
  await assert.rejects(stat(active.databasePath), { code: 'ENOENT' });

  const f = await fixture(t);
  const original = 'existing database placeholder';
  await f.write(f.databasePath, original);
  await assertRefused(f, f.tokenPath);
  assert.equal(await readFile(f.databasePath, 'utf8'), original);
});

test('leaves a previous database sidecar untouched when the main file is missing', async t => {
  const f = await fixture(t);
  const walPath = `${f.databasePath}-wal`;
  await f.write(walPath, 'existing sidecar placeholder');
  await assertRefused(f);
  assert.equal(await readFile(walPath, 'utf8'), 'existing sidecar placeholder');
  await assert.rejects(stat(f.databasePath), { code: 'ENOENT' });
});

test('only one concurrent initializer publishes, and both remove their staging directories', async t => {
  const f = await fixture(t);
  const outcomes = await Promise.allSettled([f.init(f.tokenPath), f.init(f.tokenPath)]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  assert.equal(outcomes.filter(outcome => outcome.status === 'rejected').length, 1);
  assert.ok(!(await readdir(f.directory)).some(name => name.startsWith('.telegram-init-')));
  assert.equal((await stat(f.databasePath)).mode & 0o777, 0o600);
});
