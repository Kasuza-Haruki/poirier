export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

export const MIGRATION_001_M1_CORE: Migration = {
  version: 1,
  name: "001_m1_core",
  sql: `
CREATE TABLE IF NOT EXISTS driver_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch TEXT NOT NULL,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS inbound_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch TEXT NOT NULL,
  seq INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  sender_key TEXT NOT NULL,
  sender_wxid TEXT,
  avatar_sig TEXT,
  kind TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL DEFAULT '',
  quote_sender TEXT,
  quote_content TEXT,
  media_path TEXT,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  is_self INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL,
  dedup_key TEXT NOT NULL,
  gap_detected INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(epoch, seq)
);

CREATE INDEX IF NOT EXISTS idx_inbound_status_id
  ON inbound_events(status, id);

CREATE INDEX IF NOT EXISTS idx_inbound_group_status_id
  ON inbound_events(group_id, status, id);

CREATE INDEX IF NOT EXISTS idx_inbound_group_dedup
  ON inbound_events(group_id, dedup_key);

CREATE TABLE IF NOT EXISTS bot_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  idempotency_key TEXT,
  shadow INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_bot_actions_group_ts
  ON bot_actions(group_id, ts);

CREATE TABLE IF NOT EXISTS llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  tier TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  group_id TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  is_peak INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  shadow INTEGER NOT NULL DEFAULT 0,
  user_agent TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_ts
  ON llm_usage(ts);

CREATE INDEX IF NOT EXISTS idx_llm_usage_shadow_ts
  ON llm_usage(shadow, ts);

CREATE INDEX IF NOT EXISTS idx_llm_usage_tier_ts
  ON llm_usage(tier, ts);
`
};
