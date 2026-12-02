import { link, lstat, mkdtemp, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isToken, seal } from '../lib/vault.mjs';
import { loadConfiguration, readProtected } from './configuration.mjs';
import { makeVpsRuntime } from './runtime.mjs';
import { openSqlite } from './sqlite.mjs';

const migrationDirectory = fileURLToPath(new URL('../drizzle/', import.meta.url));
const tokenFileMaxBytes = 258;

function readBotToken(filename) {
  const buffer = readProtected(filename, tokenFileMaxBytes);
  try {
    const token = new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/\r?\n$/, '');
    if (!isToken(token)) throw Error('invalid_token_format');
    return token;
  } finally {
    buffer.fill(0);
  }
}

async function requireUnusedDatabasePath(databasePath) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    try {
      await lstat(databasePath + suffix);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw Error('new_database_path_required');
  }
}

async function initializeState(configuration, tokenPath) {
  if (configuration.activated !== false) throw Error('inactive_configuration_required');
  const { databasePath, runtimeConfig, authentication: { ownerId } } = configuration;
  await requireUnusedDatabasePath(databasePath);
  const record = tokenPath === undefined ? null : await seal(runtimeConfig.master, ownerId, readBotToken(tokenPath));

  // Keep every SQLite file private until the complete database is ready.
  const stage = await mkdtemp(join(dirname(databasePath), '.telegram-init-'));
  try {
    const stagedPath = join(stage, 'bridge.sqlite');
    const reservation = await open(stagedPath, 'wx', 0o600);
    await reservation.close();
    const db = openSqlite(stagedPath);
    let migrations;
    try {
      migrations = db.migrate(migrationDirectory);
      const runtime = makeVpsRuntime({ DB: db, config: runtimeConfig });
      if (record) await runtime.store.put(ownerId, record);
      if (!await runtime.polls.setPaused(ownerId, true)) throw Error('receiver_pause_failed');
      if (await db.prepare('PRAGMA quick_check').first('quick_check') !== 'ok') throw Error('database_check_failed');
      if (await db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').first('busy') !== 0) throw Error('database_checkpoint_failed');
    } finally {
      db.close();
    }

    // Linking in the destination directory publishes atomically without overwriting.
    await link(stagedPath, databasePath);
    return { initialized: true, configured: record !== null, receiverPaused: true, migrations };
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

async function main() {
  process.umask(0o077);
  const [configPath, tokenPath, ...extra] = process.argv.slice(2);
  if (!configPath || extra.length) throw Error('usage');
  const result = await initializeState(loadConfiguration(configPath), tokenPath);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write('telegram_vps_init_failed\n');
    process.exitCode = 1;
  });
}
