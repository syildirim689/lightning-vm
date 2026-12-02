-- A project shared with other accounts (team.ts). The project, its servers and their bills stay the owner's; a member
-- sees the project's servers (viewer) and may also start, stop and restart them and open their console (operator).
-- Everything else (order, resize, reinstall, delete, passwords, billing) stays with the owner.
CREATE TABLE project_members (
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('viewer', 'operator')),
  added_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_members_user ON project_members (user_id);
