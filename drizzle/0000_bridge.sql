CREATE TABLE telegram_credentials (
  user_id TEXT PRIMARY KEY NOT NULL,
  version INTEGER NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE telegram_inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  update_id INTEGER NOT NULL,
  version INTEGER NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  processed INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, update_id)
);
CREATE INDEX telegram_inbox_owner_seq ON telegram_inbox (user_id, seq);

CREATE TABLE telegram_poll_state (
  user_id TEXT PRIMARY KEY NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  paused_reason TEXT,
  fence INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  cursor INTEGER,
  last_success INTEGER,
  read_seq INTEGER NOT NULL DEFAULT 0,
  last_attempt INTEGER,
  last_batch_count INTEGER,
  last_error_method TEXT,
  last_error_http_status INTEGER
);

CREATE TABLE telegram_send_state (
  user_id TEXT PRIMARY KEY NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  start_seq INTEGER NOT NULL,
  started_at INTEGER NOT NULL
);

CREATE TABLE telegram_send_attempt (
  user_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  connection_id TEXT NOT NULL,
  chat_id INTEGER NOT NULL,
  reply_message_id INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('uncertain', 'sent')),
  created_at INTEGER NOT NULL,
  sent_message_id INTEGER,
  PRIMARY KEY (user_id, seq),
  UNIQUE (user_id, connection_id, chat_id, reply_message_id)
);
