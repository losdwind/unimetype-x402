CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  text TEXT NOT NULL,
  payment_hash TEXT NOT NULL UNIQUE,
  payment TEXT NOT NULL,
  state TEXT NOT NULL,
  receipt TEXT,
  runpod_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  result TEXT,
  created_at INTEGER NOT NULL
);
