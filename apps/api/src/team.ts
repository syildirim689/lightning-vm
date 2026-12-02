// Teams (migration 098): the owner of a project shares it with other accounts. A viewer sees the project's servers; an
// operator also starts, stops and restarts them and opens their console. The servers, their bills and every other
// change stay the owner's (servers.ts findServer and customerMay keep members to that).
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Req, UseGuards } from '@nestjs/common';
import { audit, SessionGuard, type AuthedRequest } from './auth';
import { pool } from './db';
import { apiError } from './errors';

type Input = Record<string, unknown>;
export const MAX_MEMBERS = 20;
const roleOf = (v: unknown) => {
  if (v !== 'viewer' && v !== 'operator') throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { role: 'INVALID_VALUE' });
  return v;
};

async function ownProject(req: AuthedRequest, id: string) {
  const { rows: [p] } = await pool.query('SELECT id, name FROM projects WHERE id = $1 AND owner_id = $2', [id, req.user.id]);
  if (!p) throw apiError(404, 'NOT_FOUND', 'Unknown project');
  return p as { id: string; name: string };
}

@Controller() @UseGuards(SessionGuard)
export class TeamController {
  @Get('projects/:id/members')
  async members(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    await ownProject(req, id);
    const { rows } = await pool.query(`SELECT u.id AS "userId", u.email, u.name, m.role, m.created_at AS "createdAt" FROM project_members m JOIN users u ON u.id = m.user_id
      WHERE m.project_id = $1 ORDER BY u.email`, [id]);
    return { members: rows, max: MAX_MEMBERS };
  }

  // An existing account, by its e-mail address. The answer is the same for an unknown address and for one that cannot
  // be added (banned, the owner), so the form does not tell who has an account beyond that one.
  @Post('projects/:id/members') @HttpCode(201)
  async add(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string, @Body() body: Input) {
    const p = await ownProject(req, id);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (!/^[^\s@]{1,64}@[^\s@]{1,255}$/.test(email)) throw apiError(400, 'VALIDATION_FAILED', 'Invalid input', { email: 'INVALID_EMAIL' });
    const role = roleOf(body?.role ?? 'viewer');
    const { rows: [u] } = await pool.query('SELECT id FROM users WHERE lower(email) = $1 AND id <> $2 AND NOT coalesce(banned, false)', [email, req.user.id]);
    if (!u) throw apiError(404, 'MEMBER_NOT_FOUND', 'No account can be added with this address');
    const { rows: [n] } = await pool.query('SELECT count(*)::int AS n FROM project_members WHERE project_id = $1', [id]);
    if (n.n >= MAX_MEMBERS) throw apiError(409, 'MEMBER_LIMIT', 'This project has as many members as it can have');
    const { rowCount } = await pool.query('INSERT INTO project_members (project_id, user_id, role, added_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [id, u.id, role, req.user.id]);
    if (!rowCount) throw apiError(409, 'ALREADY_MEMBER', 'This account is already a member');
    await audit(req, 'project.member_added', 'success', req.user.id, { projectId: id, memberId: u.id, role });
    return { projectId: p.id, userId: u.id, role };
  }

  @Put('projects/:id/members/:userId')
  async setRole(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string, @Body() body: Input) {
    await ownProject(req, id);
    const role = roleOf(body?.role);
    const { rowCount } = await pool.query('UPDATE project_members SET role = $3 WHERE project_id = $1 AND user_id = $2', [id, userId, role]);
    if (!rowCount) throw apiError(404, 'NOT_FOUND', 'Not a member');
    await audit(req, 'project.member_role', 'success', req.user.id, { projectId: id, memberId: userId, role });
    return { projectId: id, userId, role };
  }

  // The owner removes a member; a member leaves by removing themself.
  @Delete('projects/:id/members/:userId') @HttpCode(204)
  async remove(@Req() req: AuthedRequest, @Param('id', ParseUUIDPipe) id: string, @Param('userId', ParseUUIDPipe) userId: string) {
    const { rowCount } = await pool.query(`DELETE FROM project_members m WHERE m.project_id = $1 AND m.user_id = $2
      AND ($2 = $3 OR EXISTS (SELECT 1 FROM projects p WHERE p.id = m.project_id AND p.owner_id = $3))`, [id, userId, req.user.id]);
    if (!rowCount) throw apiError(404, 'NOT_FOUND', 'Not a member');
    await audit(req, userId === req.user.id ? 'project.member_left' : 'project.member_removed', 'success', req.user.id, { projectId: id, memberId: userId });
  }

  // The projects other accounts share with this one.
  @Get('shared-projects')
  async shared(@Req() req: AuthedRequest) {
    const { rows } = await pool.query(`SELECT p.id, p.name, m.role, o.email AS "ownerEmail", m.created_at AS "since",
        (SELECT count(*)::int FROM servers s WHERE s.project_id = p.id AND s.state <> 'deleted') AS servers
      FROM project_members m JOIN projects p ON p.id = m.project_id JOIN users o ON o.id = p.owner_id WHERE m.user_id = $1 ORDER BY p.name`, [req.user.id]);
    return { projects: rows };
  }
}
