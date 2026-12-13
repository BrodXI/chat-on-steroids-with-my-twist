import { z } from 'zod';
import { createHash } from 'node:crypto';
import { redactSecretText } from '../redaction.js';
import type { PluginSnapshot } from '../../shared/plugins.js';
import type { ManagedSkill } from '../../shared/skills.js';
import { PROJECT_COLORS, type LocalProject } from '../../shared/projects.js';
import { SKILL_ID_PATTERN } from '../../shared/skills.js';
import { REASONING_EFFORTS } from '../../shared/session.js';

const id = z.string().min(1).max(80);
const sessionId = z.string().regex(/^[0-9a-z-]{8,64}$/);
const uuid = z.string().uuid().refine(value => value === value.toLowerCase());
const skillId = z.string().regex(SKILL_ID_PATTERN);
const offset = z.number().int().min(0).max(10000).default(0);
const count = z.number().int().min(1).max(20).default(10);
const conversationId = z.string().min(1).max(128);
const query = z.string().trim().min(1).max(200);
const name = (max: number) => z.string().trim().min(1).max(max).refine(value => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value));
const text = z.string().trim().min(1).max(64000);
const selection = z.object({ model: z.string().min(1).max(80), reasoningEffort: z.enum(REASONING_EFFORTS) }).strict().optional();

export const cosInspectSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('status') }).strict(),
  z.object({ action: z.literal('health') }).strict(),
  z.object({ action: z.literal('plugins') }).strict(),
  z.object({ action: z.literal('plugin'), id, offset }).strict(),
  z.object({ action: z.literal('skills'), offset }).strict(),
  z.object({ action: z.literal('skill_read'), id: skillId, offset: z.number().int().min(0).max(500000).default(0), revision: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),
  z.object({ action: z.literal('skill_check'), id: skillId }).strict(),
  z.object({ action: z.literal('projects') }).strict(),
  z.object({ action: z.literal('chats'), cursor: z.object({ updatedAt: z.number().int().nonnegative(), id: sessionId }).strict().optional(), limit: count, query: query.optional() }).strict(),
  z.object({ action: z.literal('chat_find'), sessionId, query, from: z.number().int().min(0).max(10000000).default(0), limit: count }).strict(),
  z.object({ action: z.literal('chat'), sessionId, before: z.number().int().positive().max(10000000).optional(), limit: count }).strict(),
  z.object({ action: z.literal('chat_live'), sessionId }).strict(),
  z.object({ action: z.literal('chat_inputs'), sessionId, limit: count }).strict(),
  z.object({ action: z.literal('models') }).strict(),
  z.object({ action: z.literal('receipt'), id: uuid }).strict()
]);

export const cosManageSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('plugin_install'), catalogId: id }).strict(),
  z.object({ action: z.literal('plugin_restart'), id }).strict(),
  z.object({ action: z.literal('plugin_update'), id }).strict(),
  z.object({ action: z.literal('plugin_remove'), id }).strict(),
  z.object({ action: z.literal('plugin_enable'), id, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('plugin_tool_enable'), id, name: z.string().min(1).max(256), enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('plugin_refresh') }).strict(),
  z.object({ action: z.literal('skill_refresh') }).strict(),
  z.object({ action: z.literal('skill_enable'), id: skillId, enabled: z.boolean() }).strict(),
  z.object({ action: z.literal('skill_import'), url: z.string().url().max(2048) }).strict(),
  z.object({ action: z.literal('skill_update'), id: skillId }).strict(),
  z.object({ action: z.literal('skill_remove'), id: skillId }).strict(),
  z.object({ action: z.literal('chat_create'), id: uuid, text, selection }).strict(),
  z.object({ action: z.literal('chat_send'), id: uuid, sessionId, text, selection, interrupt: z.boolean().optional() }).strict(),
  z.object({ action: z.literal('chat_cancel'), sessionId, id: uuid }).strict(),
  z.object({ action: z.literal('chat_rename'), sessionId, conversationId, title: name(120) }).strict(),
  z.object({ action: z.literal('chat_stop'), sessionId, conversationId, turnId: z.string().min(1).max(256) }).strict(),
  z.object({ action: z.literal('project_rename'), projectId: uuid, name: name(160) }).strict(),
  z.object({ action: z.literal('project_color'), projectId: uuid, color: z.enum(PROJECT_COLORS).nullable() }).strict(),
  z.object({ action: z.literal('project_add'), folder: z.string().min(1).max(4096) }).strict(),
  z.object({ action: z.literal('project_github_add'), url: z.string().url().max(300) }).strict(),
  z.object({ action: z.literal('project_native_create') }).strict()
]);

/** Never forward the renderer's full snapshot. Config values, launch commands,
 * URLs, credentials, errors and tool descriptions can contain private material. */
export function pluginInventory(snapshot: PluginSnapshot) {
  return {
    schemaRevision: snapshot.schemaRevision,
    installed: snapshot.plugins.map(p => ({
      id: p.id, name: p.name, catalogId: p.catalogId, version: p.version, enabled: p.enabled,
      status: p.status, toolCount: p.tools.length, publishedCount: p.tools.filter(t => t.published).length,
      hasError: !!p.error
    })),
    catalog: snapshot.catalog.map(p => ({ id: p.id, name: p.name, version: p.source.version,
      requiresConfiguration: p.fields.some(f => f.required) }))
  };
}

export function skillInventory(rows: ManagedSkill[], start = 0) {
  const entries = rows.slice(start, start + 50).map(s => ({
    id: s.id, name: s.name, enabled: s.enabled !== false, githubImported: s.origin?.kind === 'github'
  }));
  return { entries, total: rows.length, nextOffset: start + entries.length < rows.length ? start + entries.length : null };
}

export function projectView(project: LocalProject) {
  return { id: project.id, name: project.name, githubOnly: project.githubOnly === true,
    color: project.color ?? null, nativeProjectState: project.chatgpt?.state ?? 'unlinked' };
}

/** Page the redacted representation. Subsequent reads pin precisely the bytes shown to the caller. */
export function skillBodyPage(body: string, offset: number, expectedRevision?: string) {
  const safe = redactSecretText(body);
  const revision = createHash('sha256').update(safe).digest('hex');
  if ((offset > 0 && !expectedRevision) || (expectedRevision && expectedRevision !== revision))
    throw new Error('Skill changed or revision is missing. Read from offset zero.');
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > safe.length ||
      (offset > 0 && /[\uDC00-\uDFFF]/.test(safe[offset] ?? '')))
    throw new Error('Invalid skill page offset.');
  let end = Math.min(offset + 8000, safe.length);
  if (end < safe.length && /[\uD800-\uDBFF]/.test(safe[end - 1] ?? '')) end--;
  return { revision, text: safe.slice(offset, end), nextOffset: end < safe.length ? end : null };
}
