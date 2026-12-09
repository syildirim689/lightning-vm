-- Everything people do in the panel, as a readable log (request-log.ts): every request that changes something, and
-- with the "all" setting also what was read and which pages were opened. Kept as long as the logging settings say.
CREATE TABLE request_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  via text NOT NULL DEFAULT 'session' CHECK (via IN ('session', 'token', 'anonymous')),
  method text NOT NULL,
  route text,
  path text NOT NULL,
  status integer,
  duration_ms integer,
  ip inet,
  user_agent text,
  request_id text,
  details jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX request_log_at ON request_log (at DESC);
CREATE INDEX request_log_user ON request_log (user_id, at DESC);

-- Recorded console sessions (the console gateway writes the compressed file; console-recordings.ts serves it).
CREATE TABLE console_recordings (
  id uuid PRIMARY KEY,
  user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  connection_id uuid,
  server_id uuid,
  vm text NOT NULL,
  vm_name text NOT NULL DEFAULT '',
  input boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'issued' CHECK (status IN ('issued', 'recording', 'done', 'failed', 'unused')),
  reason text,
  issued_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  ended_at timestamptz,
  duration_ms bigint,
  bytes bigint
);
CREATE INDEX console_recordings_issued ON console_recordings (issued_at DESC);
