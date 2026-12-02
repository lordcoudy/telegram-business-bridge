CREATE TABLE IF NOT EXISTS vps_gateway_nonce (
  nonce TEXT PRIMARY KEY,
  claimed_at INTEGER NOT NULL
);
