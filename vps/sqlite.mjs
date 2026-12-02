import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Local D1 subset used by the unchanged stores. No network or implicit migrations.
// A whole batch executes synchronously in one BEGIN IMMEDIATE transaction: there
// is no await boundary permitting another task to interleave on this connection.
export function openSqlite(path = ':memory:', { readOnly = false } = {}) {
  const connection = new DatabaseSync(path, { readOnly, enableForeignKeyConstraints: true });
  connection.exec('PRAGMA busy_timeout=5000');
  if (!readOnly) {
    connection.exec('PRAGMA journal_mode=WAL');
    connection.exec('PRAGMA synchronous=FULL');
  }
  const marker = Symbol('sqlite-statement');
  let closed = false;
  const available = () => { if (closed) throw Error('storage_closed'); };
  const plain = row => row == null ? null : { ...row };
  function execute(statement) {
    available();
    if (statement?.[marker] !== connection) throw Error('foreign_statement');
    const prepared = connection.prepare(statement.sql);
    const before = connection.prepare('SELECT total_changes() AS n').get().n;
    let results = [];
    if (prepared.columns().length) results = prepared.all(...statement.args).map(plain);
    else prepared.run(...statement.args);
    const after = connection.prepare('SELECT total_changes() AS n, last_insert_rowid() AS id').get();
    return { success: true, results, meta: { changes: after.n - before, last_row_id: after.id } };
  }
  function statement(sql, args = []) {
    if (typeof sql !== 'string' || !sql.trim()) throw Error('invalid_sql');
    return {
      [marker]: connection, sql, args,
      bind(...values) { return statement(sql, values); },
      async all() { return execute(this); },
      async run() { return execute(this); },
      async first(column) {
        const row = execute(this).results[0] ?? null;
        if (row === null || column === undefined) return row;
        if (!Object.hasOwn(row, column)) throw Error('column_not_found');
        return row[column];
      },
    };
  }
  const api = {
    prepare(sql) { available(); return statement(sql); },
    async batch(statements) {
      available();
      if (!Array.isArray(statements) || statements.length === 0) throw Error('invalid_batch');
      if (statements.some(s => s?.[marker] !== connection)) throw Error('foreign_statement');
      connection.exec('BEGIN IMMEDIATE');
      try {
        const results = statements.map(execute);
        connection.exec('COMMIT');
        return results;
      } catch (error) {
        connection.exec('ROLLBACK');
        throw error;
      }
    },
    async exec(sql) { available(); connection.exec(sql); return { count: 1, duration: 0 }; },
    close() { if (!closed) { connection.close(); closed = true; } },
    // Migration input is trusted local reviewed SQL, never caller/Telegram data.
    migrate(directory, {through} = {}) {
      available();
      if (readOnly) throw Error('storage_read_only');
      const files = readdirSync(directory).filter(n => /^\d{4}_[a-z0-9_]+\.sql$/.test(n) && (!through || n<=through)).sort();
      connection.exec('CREATE TABLE IF NOT EXISTS vps_schema_migrations (name TEXT PRIMARY KEY, sha256 TEXT NOT NULL)');
      connection.exec('BEGIN IMMEDIATE');
      try {
        const known = connection.prepare('SELECT name, sha256 FROM vps_schema_migrations ORDER BY name').all();
        if (known.some((row, i) => row.name !== files[i])) throw Error('migration_history_mismatch');
        for (const name of files) {
          const sql = readFileSync(join(directory, name), 'utf8');
          const hash = createHash('sha256').update(sql).digest('hex');
          const saved = known.find(row => row.name === name);
          if (saved) { if (saved.sha256 !== hash) throw Error('migration_checksum_mismatch'); continue; }
          connection.exec(sql);
          connection.prepare('INSERT INTO vps_schema_migrations(name,sha256) VALUES (?,?)').run(name, hash);
        }
        connection.exec('CREATE TABLE IF NOT EXISTS vps_adapter_migrations (version INTEGER PRIMARY KEY, sha256 TEXT NOT NULL)');
        const gatewaySql = 'CREATE TABLE vps_gateway_nonce (nonce TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL)';
        const gatewayHash = createHash('sha256').update(gatewaySql).digest('hex');
        const adapterVersions = connection.prepare('SELECT version, sha256 FROM vps_adapter_migrations ORDER BY version').all();
        if (adapterVersions.length > 1 || (adapterVersions[0] && (adapterVersions[0].version !== 1 || adapterVersions[0].sha256 !== gatewayHash))) throw Error('adapter_migration_history_mismatch');
        if (!adapterVersions.length) {
          connection.exec(gatewaySql);
          connection.prepare('INSERT INTO vps_adapter_migrations(version,sha256) VALUES (?,?)').run(1, gatewayHash);
        }
        connection.exec('COMMIT');
        return files.length;
      } catch (error) {
        connection.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return api;
}
