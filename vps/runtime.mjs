import { makePollStore } from '../lib/poll-store.mjs';

export function makeVpsRuntime({ DB, config }) {
  if (!DB?.prepare || !DB?.batch || !config) throw Error('invalid_runtime');
  const store = {
    async get(user) {
      return DB.prepare('SELECT version, iv, ciphertext FROM telegram_credentials WHERE user_id=?').bind(user).first();
    },
    async put(user, record) {
      await DB.prepare(`
        INSERT INTO telegram_credentials (user_id, version, iv, ciphertext, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET version=excluded.version, iv=excluded.iv,
          ciphertext=excluded.ciphertext, updated_at=excluded.updated_at
      `).bind(user, record.version, record.iv, record.ciphertext, new Date().toISOString()).run();
    },
  };
  return { DB, config: Object.freeze({ ...config }), store, polls: makePollStore(DB) };
}
