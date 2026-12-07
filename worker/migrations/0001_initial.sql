-- Purseri initial D1 schema (SQLite)
-- Covers tenant state, encrypted keystores, policies, payment requests (with idempotency),
-- Task Vault capabilities/payments/receipts, hash-chained audit logs, auth sessions, MCP tokens, and seed ledger.

CREATE TABLE IF NOT EXISTS tenants (
  owner_pubkey TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_pubkey TEXT NOT NULL UNIQUE,
  keystore_version INTEGER NOT NULL DEFAULT 1,
  keystore_salt TEXT NOT NULL,
  keystore_iv TEXT NOT NULL,
  keystore_tag TEXT NOT NULL,
  keystore_ciphertext TEXT NOT NULL,
  frozen_at TEXT,
  claimed_initial_funding INTEGER NOT NULL DEFAULT 0 CHECK (claimed_initial_funding IN (0, 1)),
  pending_initial_funding_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS system_keystores (
  key_name TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  salt TEXT NOT NULL,
  iv TEXT NOT NULL,
  tag TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS policies (
  owner_pubkey TEXT PRIMARY KEY REFERENCES tenants(owner_pubkey) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  policy_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS payment_requests (
  id TEXT PRIMARY KEY,
  owner_pubkey TEXT NOT NULL REFERENCES tenants(owner_pubkey) ON DELETE CASCADE,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT,
  approval_expires_at TEXT,
  tx_signature TEXT,
  may_have_moved_funds INTEGER NOT NULL DEFAULT 0 CHECK (may_have_moved_funds IN (0, 1)),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (owner_pubkey, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_payment_requests_owner_created
  ON payment_requests (owner_pubkey, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_requests_status_approval_expires
  ON payment_requests (status, approval_expires_at);

CREATE INDEX IF NOT EXISTS idx_payment_requests_owner_status_created
  ON payment_requests (owner_pubkey, status, created_at);

CREATE TABLE IF NOT EXISTS task_capabilities (
  owner_pubkey TEXT NOT NULL REFERENCES tenants(owner_pubkey) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  agent_signer TEXT NOT NULL,
  status TEXT NOT NULL,
  budget_lamports INTEGER NOT NULL,
  spent_lamports INTEGER NOT NULL DEFAULT 0,
  per_payment_cap_lamports INTEGER NOT NULL,
  expiry INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_pubkey, task_id)
);

CREATE INDEX IF NOT EXISTS idx_task_capabilities_status_expiry
  ON task_capabilities (status, expiry);

CREATE TABLE IF NOT EXISTS task_payments (
  owner_pubkey TEXT NOT NULL,
  task_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  service_id TEXT NOT NULL,
  amount_lamports INTEGER NOT NULL,
  status TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (owner_pubkey, task_id, payment_id),
  FOREIGN KEY (owner_pubkey, task_id) REFERENCES task_capabilities(owner_pubkey, task_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS task_receipts (
  owner_pubkey TEXT NOT NULL,
  task_id TEXT NOT NULL,
  payment_id TEXT NOT NULL,
  worker TEXT NOT NULL,
  service_id TEXT NOT NULL,
  amount_lamports INTEGER NOT NULL,
  settled_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (owner_pubkey, task_id, payment_id),
  FOREIGN KEY (owner_pubkey, task_id) REFERENCES task_capabilities(owner_pubkey, task_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_logs (
  owner_pubkey TEXT NOT NULL REFERENCES tenants(owner_pubkey) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL UNIQUE,
  at TEXT NOT NULL,
  request_id TEXT,
  event TEXT NOT NULL,
  sealed_iv TEXT NOT NULL,
  sealed_tag TEXT NOT NULL,
  sealed_ciphertext TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  hash TEXT NOT NULL,
  PRIMARY KEY (owner_pubkey, seq)
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_owner_seq_desc
  ON audit_logs (owner_pubkey, seq DESC);

CREATE TABLE IF NOT EXISTS auth_challenges (
  challenge_id TEXT PRIMARY KEY,
  pubkey TEXT NOT NULL,
  message TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires
  ON auth_challenges (expires_at);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token_hash TEXT PRIMARY KEY,
  owner_pubkey TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_expires
  ON auth_sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_owner
  ON auth_sessions (owner_pubkey);

CREATE TABLE IF NOT EXISTS mcp_tokens (
  owner_pubkey TEXT PRIMARY KEY REFERENCES tenants(owner_pubkey) ON DELETE CASCADE,
  token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS seed_grants (
  grant_id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_pubkey TEXT NOT NULL,
  granted_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_seed_grants_granted_at
  ON seed_grants (granted_at);
