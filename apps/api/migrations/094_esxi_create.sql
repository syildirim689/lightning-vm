-- Servers on a standalone ESXi: images the panel downloads into the host itself (the image gets the import's id).
CREATE TABLE image_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pool_id uuid NOT NULL REFERENCES resource_pools(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  preset text NOT NULL,
  url text NOT NULL,
  sums_url text NOT NULL,
  state text NOT NULL DEFAULT 'copying' CHECK (state IN ('copying', 'ready', 'failed')),
  size_bytes bigint,
  copied_bytes bigint NOT NULL DEFAULT 0,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- What discovery now says of a standalone ESXi that may create VMs, so that nobody has to discover it again.
UPDATE vmware_connections SET operations = operations || jsonb_build_object('cloneFromImage', COALESCE(operations->'createVm', 'false'::jsonb)),
  compat = CASE WHEN compat IS NULL THEN NULL ELSE compat || '{"clone": true, "customization": "guestinfo"}'::jsonb END
WHERE kind = 'esxi' AND write_api = 'available';
