-- Server types (VPS, VDS, the operator's own): a catalog record with a guarantee class. A dedicated server is counted
-- 1:1 in its location's capacity (capacity.ts, costOf); servers.dedicated keeps what the server was sold with.
CREATE TABLE server_types (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9-]{1,23}$'),
  name_tr text NOT NULL CHECK (length(name_tr) BETWEEN 1 AND 40),
  name_en text NOT NULL CHECK (length(name_en) BETWEEN 1 AND 40),
  description_tr text NOT NULL DEFAULT '' CHECK (length(description_tr) <= 300),
  description_en text NOT NULL DEFAULT '' CHECK (length(description_en) <= 300),
  guarantee text NOT NULL DEFAULT 'shared' CHECK (guarantee IN ('shared', 'dedicated')),
  icon text NOT NULL DEFAULT 'server' CHECK (icon ~ '^[a-z0-9-]{1,30}$'),
  sort int NOT NULL DEFAULT 0 CHECK (sort BETWEEN 0 AND 10000),
  active boolean NOT NULL DEFAULT true,
  builtin boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO server_types (key, name_tr, name_en, guarantee, icon, sort, builtin) VALUES
  ('vps', 'VPS', 'VPS', 'shared', 'server', 10, true),
  ('vds', 'VDS', 'VDS', 'dedicated', 'cpu', 20, true);
ALTER TABLE packages ADD COLUMN type_key text NOT NULL DEFAULT 'vps' REFERENCES server_types(key) ON DELETE RESTRICT;
ALTER TABLE custom_rules ADD COLUMN type_key text NOT NULL DEFAULT 'vps' REFERENCES server_types(key) ON DELETE RESTRICT;
ALTER TABLE servers ADD COLUMN type_key text NOT NULL DEFAULT 'vps' REFERENCES server_types(key) ON DELETE RESTRICT,
  ADD COLUMN dedicated boolean NOT NULL DEFAULT false,
  -- When the worker last saw the hypervisor hold the reservation; NULL until then, and while the VM is rebuilt, resized or reverted.
  ADD COLUMN reserved_at timestamptz;
CREATE INDEX packages_type_idx ON packages (type_key);
CREATE INDEX servers_type_idx ON servers (type_key);
