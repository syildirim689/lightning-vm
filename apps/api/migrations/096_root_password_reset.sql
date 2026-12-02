-- Emergency root password (servers.ts resetRootPassword): set in the running server by the worker. The new password
-- waits in the operation (hash and encrypted copy) and replaces the server's only once the guest has it.
ALTER TABLE operations DROP CONSTRAINT operations_kind_check;
ALTER TABLE operations ADD CONSTRAINT operations_kind_check
  CHECK (kind IN ('create', 'delete', 'power_on', 'shutdown', 'power_off', 'reset', 'snapshot_create', 'snapshot_revert', 'snapshot_delete', 'resize', 'reinstall',
    'backup_create', 'backup_restore', 'backup_delete', 'migrate', 'disk_add', 'disk_remove', 'nic_add', 'nic_remove', 'image_create', 'password_reset'));
