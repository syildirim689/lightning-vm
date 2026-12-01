-- Storage of a location (which datastore a new server's disk goes to), load balancing between its hosts and datastores,
-- and who had an address when.
ALTER TABLE vmware_datastores ADD COLUMN refreshed_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE resource_pools
  ADD COLUMN datastore_policy text NOT NULL DEFAULT 'most_free' CHECK (datastore_policy IN ('most_free', 'best_fit', 'in_order')),
  ADD COLUMN datastore_paused text[] NOT NULL DEFAULT '{}',
  ADD COLUMN balance_mode text NOT NULL DEFAULT 'off' CHECK (balance_mode IN ('off', 'suggest', 'auto')),
  ADD COLUMN balance_cpu_pct int NOT NULL DEFAULT 90 CHECK (balance_cpu_pct BETWEEN 50 AND 100),
  ADD COLUMN balance_memory_pct int NOT NULL DEFAULT 90 CHECK (balance_memory_pct BETWEEN 50 AND 100),
  ADD COLUMN balance_storage_pct int NOT NULL DEFAULT 80 CHECK (balance_storage_pct BETWEEN 50 AND 100),
  ADD COLUMN balance_minutes int NOT NULL DEFAULT 15 CHECK (balance_minutes BETWEEN 10 AND 120);

-- Where a server is and what it uses there, as last measured (worker power.mjs). bytes: what its files take and may
-- still grow to; NULL until it was measured on that datastore.
CREATE TABLE server_placement (
  server_id uuid PRIMARY KEY REFERENCES servers(id) ON DELETE CASCADE,
  datastore_moref text,
  host_moref text,
  bytes bigint,
  cpu_mhz int,
  memory_mb int,
  placed_at timestamptz NOT NULL DEFAULT now(),
  measured_at timestamptz
);
-- What the hosts carried lately (two days are kept).
CREATE TABLE host_loads (
  connection_id uuid NOT NULL REFERENCES vmware_connections(id) ON DELETE CASCADE,
  host_moref text NOT NULL,
  at timestamptz NOT NULL DEFAULT now(),
  cpu_mhz bigint NOT NULL, cpu_total_mhz bigint NOT NULL,
  memory_mb bigint NOT NULL, memory_total_mb bigint NOT NULL,
  PRIMARY KEY (connection_id, host_moref, at)
);
-- Moves the balancer started or suggested.
CREATE TABLE balance_moves (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id uuid NOT NULL REFERENCES resource_pools(id) ON DELETE CASCADE,
  server_id uuid NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (reason IN ('cpu', 'memory', 'storage')),
  source text NOT NULL, target text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('started', 'suggested', 'failed')),
  error text,
  operation_id uuid REFERENCES operations(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX balance_moves_pool ON balance_moves (pool_id, created_at DESC);

-- A location's datastores with the room left for new disks: the capacity less what the location keeps back, times its
-- overcommit, less what is promised there already and the disks placed since it was last read.
CREATE VIEW pool_datastores AS
SELECT x.pool_id, x.connection_id, x.moref, x.name, x.type, x.capacity_bytes, x.free_bytes, x.uncommitted_bytes, x.accessible, x.maintenance_mode,
  x.host_morefs, x.refreshed_at, x.sort_order, x.paused, x.pending_bytes, x.datastore_policy,
  CASE WHEN x.capacity_bytes > 0 THEN round((x.capacity_bytes - x.free_bytes) * 100.0 / x.capacity_bytes, 1) ELSE 100 END AS used_pct,
  GREATEST(0, floor(x.capacity_bytes * (100 - x.reserve_storage_pct) / 100.0 * x.storage_overcommit)
    - (x.capacity_bytes - x.free_bytes + x.uncommitted_bytes) - x.pending_bytes)::bigint AS room_bytes,
  GREATEST(0, x.free_bytes - x.pending_bytes)::bigint AS real_bytes
FROM (SELECT p.id AS pool_id, d.*, array_position(p.datastore_morefs, d.moref) AS sort_order, d.moref = ANY(p.datastore_paused) AS paused,
    p.datastore_policy, p.reserve_storage_pct, p.storage_overcommit,
    (SELECT COALESCE(sum(s.disk_gb), 0)::bigint * 1073741824 FROM server_placement sp JOIN servers s ON s.id = sp.server_id JOIN resource_pools o ON o.id = s.pool_id
      WHERE o.connection_id = d.connection_id AND sp.datastore_moref = d.moref AND sp.bytes IS NULL AND s.state <> 'deleted'
        AND (s.state = 'provisioning' OR sp.placed_at > d.refreshed_at)) AS pending_bytes
  FROM resource_pools p JOIN vmware_datastores d ON d.connection_id = p.connection_id AND d.moref = ANY(p.datastore_morefs)) x;

-- Who had an address, on which server, from when until when. Written by the database itself, so that no way of giving
-- or taking an address is missed. Ended entries are removed after two years (balance.ts).
CREATE TABLE ip_history (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  address inet NOT NULL,
  ip_pool_id uuid,
  kind text,
  server_id uuid,
  server_name text,
  owner_id uuid REFERENCES users(id) ON DELETE SET NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz
);
CREATE INDEX ip_history_address ON ip_history (address, assigned_at DESC);
CREATE INDEX ip_history_server ON ip_history (server_id);
CREATE INDEX ip_history_owner ON ip_history (owner_id);
INSERT INTO ip_history (address, ip_pool_id, kind, server_id, server_name, owner_id, assigned_at)
  SELECT a.address, a.ip_pool_id, a.kind, s.id, s.name, s.owner_id, a.allocated_at FROM ip_allocations a JOIN servers s ON s.id = a.server_id;

CREATE FUNCTION ip_history_of_allocation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO ip_history (address, ip_pool_id, kind, server_id, server_name, owner_id)
      SELECT NEW.address, NEW.ip_pool_id, NEW.kind, s.id, s.name, s.owner_id FROM servers s WHERE s.id = NEW.server_id;
  ELSE
    UPDATE ip_history SET released_at = now() WHERE address = OLD.address AND server_id = OLD.server_id AND released_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER ip_allocations_history AFTER INSERT OR DELETE ON ip_allocations FOR EACH ROW EXECUTE FUNCTION ip_history_of_allocation();
-- A server handed over: the address changes hands with it. A renamed one keeps its entry.
CREATE FUNCTION ip_history_of_server() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
    UPDATE ip_history SET released_at = now() WHERE server_id = NEW.id AND released_at IS NULL;
    INSERT INTO ip_history (address, ip_pool_id, kind, server_id, server_name, owner_id)
      SELECT a.address, a.ip_pool_id, a.kind, NEW.id, NEW.name, NEW.owner_id FROM ip_allocations a WHERE a.server_id = NEW.id;
  ELSIF NEW.name IS DISTINCT FROM OLD.name THEN
    UPDATE ip_history SET server_name = NEW.name WHERE server_id = NEW.id AND released_at IS NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER servers_ip_history AFTER UPDATE OF owner_id, name ON servers FOR EACH ROW EXECUTE FUNCTION ip_history_of_server();
