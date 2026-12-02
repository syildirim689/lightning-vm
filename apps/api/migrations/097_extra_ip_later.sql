-- Extra IPv4 added to (and given back from) a running server (extra-ips.ts). The price an address added later was
-- sold at stays on its row, so giving it back lowers the server's price by what it raised it; addresses bought with
-- the order have none (their share is the location's price at the time they are given back).
-- network_apply: the addresses the panel holds written into a VMware guest by cloud-init on a restart.
ALTER TABLE ip_allocations ADD COLUMN price_monthly numeric(12,2);
ALTER TABLE operations DROP CONSTRAINT operations_kind_check;
ALTER TABLE operations ADD CONSTRAINT operations_kind_check
  CHECK (kind IN ('create', 'delete', 'power_on', 'shutdown', 'power_off', 'reset', 'snapshot_create', 'snapshot_revert', 'snapshot_delete', 'resize', 'reinstall',
    'backup_create', 'backup_restore', 'backup_delete', 'migrate', 'disk_add', 'disk_remove', 'nic_add', 'nic_remove', 'image_create', 'password_reset',
    'network_apply'));
