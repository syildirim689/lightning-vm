-- Storage of a location (which datastore a new server's disk goes to), load balancing between its hosts and datastores,
-- and who had an address when.
ALTER TABLE vmware_datastores ADD COLUMN refreshed_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE resource_pools
  ADD COLUMN datastore_policy text NOT NULL DEFAULT 'most_free' CHECK (datastore_policy IN ('most_free', 'best_fit', 'in_order')),
  ADD COLUMN datastore_paused text[] NOT NULL DEFAULT '{}',
  ADD COLUMN balance_mode text NOT NULL DEFAULT 'off' CHECK (balance_mode IN ('off', 'suggest', 'auto')),
  ADD COLUMN name_pattern text;
-- The name its VM is shown under in vSphere (NULL: lvm-<id>).
ALTER TABLE servers ADD COLUMN vm_label text;

-- A host's own limits; what is NULL follows the default (settings "hostLimits"). Kept apart from vmware_hosts, whose rows
-- every discovery writes anew.
CREATE TABLE host_limits (
  connection_id uuid NOT NULL REFERENCES vmware_connections(id) ON DELETE CASCADE,
  host_moref text NOT NULL,
  cpu_pct int CHECK (cpu_pct BETWEEN 50 AND 100),
  memory_pct int CHECK (memory_pct BETWEEN 50 AND 100),
  storage_pct int CHECK (storage_pct BETWEEN 50 AND 100),
  minutes int CHECK (minutes BETWEEN 10 AND 120),
  stop_sales boolean,
  alert boolean,
  PRIMARY KEY (connection_id, host_moref)
);
-- Hosts and datastores over a limit now (limits.ts).
CREATE TABLE over_limits (
  connection_id uuid NOT NULL REFERENCES vmware_connections(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('host', 'datastore')),
  moref text NOT NULL,
  reason text NOT NULL CHECK (reason IN ('cpu', 'memory', 'storage')),
  since timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (connection_id, kind, moref)
);
-- Every host with the limits that hold for it.
CREATE VIEW host_effective_limits AS
SELECT h.connection_id, h.moref, h.parent, h.name,
  COALESCE(l.cpu_pct, (d.value->>'cpuPct')::int, 90) AS cpu_pct,
  COALESCE(l.memory_pct, (d.value->>'memoryPct')::int, 90) AS memory_pct,
  COALESCE(l.storage_pct, (d.value->>'storagePct')::int, 80) AS storage_pct,
  COALESCE(l.minutes, (d.value->>'minutes')::int, 15) AS minutes,
  COALESCE(l.stop_sales, (d.value->>'stopSales')::boolean, true) AS stop_sales,
  COALESCE(l.alert, (d.value->>'alert')::boolean, true) AS alert
FROM vmware_hosts h LEFT JOIN host_limits l ON l.connection_id = h.connection_id AND l.host_moref = h.moref
  LEFT JOIN settings d ON d.key = 'hostLimits';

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
  x.host_morefs, x.refreshed_at, x.sort_order, x.paused, x.pending_bytes, x.datastore_policy, x.limit_pct, x.limit_stops, x.limit_alerts,
  CASE WHEN x.capacity_bytes > 0 THEN round((x.capacity_bytes - x.free_bytes) * 100.0 / x.capacity_bytes, 1) ELSE 100 END AS used_pct,
  GREATEST(0, floor(x.capacity_bytes * (100 - x.reserve_storage_pct) / 100.0 * x.storage_overcommit)
    - (x.capacity_bytes - x.free_bytes + x.uncommitted_bytes) - x.pending_bytes)::bigint AS room_bytes,
  GREATEST(0, x.free_bytes - x.pending_bytes)::bigint AS real_bytes
FROM (SELECT p.id AS pool_id, d.*, array_position(p.datastore_morefs, d.moref) AS sort_order, d.moref = ANY(p.datastore_paused) AS paused,
    p.datastore_policy,
    -- Of the location's hosts that reach it, the strictest; without any, the default.
    COALESCE(lim.pct, 80) AS limit_pct, COALESCE(lim.stops, true) AS limit_stops, COALESCE(lim.alerts, true) AS limit_alerts, p.reserve_storage_pct, p.storage_overcommit,
    (SELECT COALESCE(sum(s.disk_gb), 0)::bigint * 1073741824 FROM server_placement sp JOIN servers s ON s.id = sp.server_id JOIN resource_pools o ON o.id = s.pool_id
      WHERE o.connection_id = d.connection_id AND sp.datastore_moref = d.moref AND sp.bytes IS NULL AND s.state <> 'deleted'
        AND (s.state = 'provisioning' OR sp.placed_at > d.refreshed_at)) AS pending_bytes
  FROM resource_pools p JOIN vmware_datastores d ON d.connection_id = p.connection_id AND d.moref = ANY(p.datastore_morefs)
  LEFT JOIN LATERAL (SELECT min(e.storage_pct) AS pct, bool_or(e.stop_sales) AS stops, bool_or(e.alert) AS alerts FROM host_effective_limits e WHERE e.connection_id = p.connection_id
    AND (e.parent = p.compute_moref OR e.moref = p.compute_moref) AND (cardinality(d.host_morefs) = 0 OR e.moref = ANY(d.host_morefs))) lim ON true) x;

-- Locations that take no new orders while every host, or every datastore, that could take one is over a limit that stops sales.
CREATE VIEW pool_sales_stopped AS
SELECT p.id AS pool_id, (SELECT min(o.reason) FROM over_limits o JOIN host_effective_limits e ON e.connection_id = o.connection_id AND e.moref = o.moref
    WHERE o.kind = 'host' AND o.connection_id = p.connection_id AND (e.parent = p.compute_moref OR e.moref = p.compute_moref)
    HAVING bool_and(e.stop_sales) AND count(*) >= (SELECT count(*) FROM vmware_hosts h WHERE h.connection_id = p.connection_id AND (h.parent = p.compute_moref OR h.moref = p.compute_moref)
      AND h.in_maintenance IS NOT TRUE AND COALESCE(h.connection_state, 'connected') = 'connected')) AS host_reason,
  (SELECT count(*) > 0 AND bool_and(d.limit_stops AND EXISTS (SELECT 1 FROM over_limits o WHERE o.connection_id = d.connection_id AND o.kind = 'datastore' AND o.moref = d.moref))
    FROM pool_datastores d WHERE d.pool_id = p.id AND d.accessible AND NOT d.paused) AS storage_over
FROM resource_pools p;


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
