// Where servers are and how full datastores and hosts are, from the report power.mjs reads every few minutes. Adapters
// that do not send it leave what discovery stored.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export async function savePlacement(db, connectionId, report) {
  if (report.datastores?.length) {
    await db.query(`UPDATE vmware_datastores d SET capacity_bytes = x."capacityBytes", free_bytes = x."freeBytes", uncommitted_bytes = x."uncommittedBytes",
        accessible = x.accessible, maintenance_mode = x."maintenanceMode", refreshed_at = now()
      FROM json_to_recordset($2) AS x(moref text, "capacityBytes" bigint, "freeBytes" bigint, "uncommittedBytes" bigint, accessible boolean, "maintenanceMode" text)
      WHERE d.connection_id = $1 AND d.moref = x.moref`, [connectionId, JSON.stringify(report.datastores)]);
  }
  const placed = (report.placed ?? []).map((p) => ({ ...p, id: p.name.slice(4) })).filter((p) => uuid.test(p.id));
  if (placed.length) {
    // Only servers of this connection: a VM with another server's name elsewhere says nothing about it.
    await db.query(`INSERT INTO server_placement (server_id, datastore_moref, host_moref, bytes, cpu_mhz, memory_mb, measured_at)
      SELECT s.id, NULLIF(x.datastore, ''), NULLIF(x.host, ''), x.bytes, x."cpuMhz", x."memoryMb", now()
      FROM json_to_recordset($2) AS x(id uuid, datastore text, host text, bytes bigint, "cpuMhz" int, "memoryMb" int)
      JOIN servers s ON s.id = x.id AND s.state <> 'deleted' JOIN resource_pools p ON p.id = s.pool_id AND p.connection_id = $1
      ON CONFLICT (server_id) DO UPDATE SET datastore_moref = COALESCE(EXCLUDED.datastore_moref, server_placement.datastore_moref), host_moref = EXCLUDED.host_moref,
        bytes = EXCLUDED.bytes, cpu_mhz = EXCLUDED.cpu_mhz, memory_mb = EXCLUDED.memory_mb, measured_at = now()`, [connectionId, JSON.stringify(placed)]);
    await db.query(`UPDATE vmware_vms v SET host_moref = x.host FROM json_to_recordset($2) AS x(name text, host text)
      WHERE v.connection_id = $1 AND v.name = x.name AND x.host <> '' AND v.host_moref IS DISTINCT FROM x.host`, [connectionId, JSON.stringify(placed)]);
  }
  for (const h of (report.hosts ?? []).filter((x) => x.connected && x.cpuTotalMhz > 0 && x.memTotalMb > 0)) {
    await db.query('INSERT INTO host_loads (connection_id, host_moref, cpu_mhz, cpu_total_mhz, memory_mb, memory_total_mb) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING',
      [connectionId, h.moref, h.cpuUsedMhz ?? 0, h.cpuTotalMhz, h.memUsedMb ?? 0, h.memTotalMb]);
  }
  await db.query("DELETE FROM host_loads WHERE at < now() - interval '2 days'");
}

// The datastore a new disk goes to: one that takes new servers and has the room for it, by the location's policy. Those
// over the location's storage limit come last. Where none has the room (thin disks promised more than there is), the one
// with the most space really free, if the disk fits there. undefined: nowhere.
export async function pickDatastore(db, s) {
  const { rows: [d] } = await db.query(`SELECT moref FROM pool_datastores JOIN resource_pools r ON r.id = pool_id
    WHERE pool_id = $1 AND accessible AND NOT paused AND COALESCE(maintenance_mode, '') IN ('', 'normal') AND (room_bytes >= $2 OR real_bytes >= $2)
    ORDER BY room_bytes >= $2 DESC, used_pct < r.balance_storage_pct DESC,
      CASE WHEN room_bytes < $2 THEN -real_bytes WHEN pool_datastores.datastore_policy = 'best_fit' THEN room_bytes WHEN pool_datastores.datastore_policy = 'in_order' THEN sort_order ELSE -room_bytes END, name
    LIMIT 1`, [s.pool_id, Number(s.disk_gb ?? 0) * 1024 ** 3]);
  return d?.moref;
}
