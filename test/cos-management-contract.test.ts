import { describe, expect, it } from 'vitest';
import { cosInspectSchema, cosManageSchema, pluginInventory, skillBodyPage } from '../src/main/mcp/cos-management-contract.js';
import type { PluginSnapshot } from '../src/shared/plugins.js';

describe('CoS management contract', () => {
  it('has strict, bounded actions and never accepts arbitrary plugin commands or credentials', () => {
    expect(cosManageSchema.safeParse({ action: 'plugin_install', catalogId: 'blender' }).success).toBe(true);
    expect(cosManageSchema.safeParse({ action: 'plugin_install', catalogId: 'blender', command: 'cmd.exe' }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'plugin_install', catalogId: 'blender', credentials: { key: 'secret' } }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'plugin_enable', id: 'x' }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'set_permissions' }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'project_github_add', url: 'https://github.com/owner/repo', accountId: 123 }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'project_github_add', url: 'https://github.com/owner/repo' }).success).toBe(true);
    expect(cosManageSchema.safeParse({ action: 'plugin_tool_enable', id: 'p', name: 'tool', enabled: false }).success).toBe(true);
    expect(cosManageSchema.safeParse({ action: 'chat_send', sessionId: 'session-123', id: 'bad', text: 'test' }).success).toBe(false);
    expect(cosInspectSchema.safeParse({ action: 'chat', sessionId: '../secret' }).success).toBe(false);
    expect(cosInspectSchema.safeParse({ action: 'chat', sessionId: 'session-123', limit: 1000 }).success).toBe(false);
  });

  it('accepts only scoped chat inspection and an explicit complete model selection', () => {
    const sessionId = 'session-123';
    const id = '12345678-1234-4234-8234-123456789abc';
    expect(cosInspectSchema.safeParse({ action: 'chat_live', sessionId }).success).toBe(true);
    expect(cosInspectSchema.safeParse({ action: 'chat_inputs', sessionId, limit: 20 }).success).toBe(true);
    expect(cosInspectSchema.safeParse({ action: 'chat_inputs', sessionId, limit: 21 }).success).toBe(false);
    expect(cosInspectSchema.safeParse({ action: 'chat_inputs', sessionId, projectId: id }).success).toBe(false);
    expect(cosInspectSchema.safeParse({ action: 'models', refresh: true }).success).toBe(false);
    const send = { action: 'chat_send', id, sessionId, text: 'test' };
    expect(cosManageSchema.safeParse(send).success).toBe(true);
    expect(cosManageSchema.safeParse({ ...send, selection: { model: 'gpt-6-2', reasoningEffort: 'high' } }).success).toBe(true);
    expect(cosManageSchema.safeParse({ ...send, selection: { model: 'gpt-6-2' } }).success).toBe(false);
    expect(cosManageSchema.safeParse({ ...send, selection: { model: 'gpt-6-2', reasoningEffort: 'invented' } }).success).toBe(false);
  });

  it('accepts bounded skill pages and exact scoped cancellation without override fields', () => {
    const sessionId = 'session-123', id = '12345678-1234-4234-8234-123456789abc';
    expect(cosInspectSchema.safeParse({ action: 'health' }).success).toBe(true);
    expect(cosInspectSchema.safeParse({ action: 'health', includeCredentials: true }).success).toBe(false);
    expect(cosInspectSchema.safeParse({ action: 'skill_read', id: 'test-skill', offset: 500001 }).success).toBe(false);
    expect(cosInspectSchema.safeParse({ action: 'skill_read', id: '../test' }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'chat_cancel', sessionId, id }).success).toBe(true);
    expect(cosManageSchema.safeParse({ action: 'chat_cancel', sessionId, id, force: true }).success).toBe(false);
  });

  it('requires exact bounded targets for search, metadata changes and Stop', () => {
    const sessionId = 'session-123', conversationId = 'chat-123';
    expect(cosInspectSchema.safeParse({ action: 'chat_find', sessionId, query: 'test' }).success).toBe(true);
    expect(cosInspectSchema.safeParse({ action: 'chat_find', sessionId, query: ' ' }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'chat_rename', sessionId, conversationId, title: 'Review' }).success).toBe(true);
    expect(cosManageSchema.safeParse({ action: 'chat_rename', sessionId, title: 'Review' }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'chat_stop', sessionId, conversationId, turnId: 'turn-1' }).success).toBe(true);
    expect(cosManageSchema.safeParse({ action: 'chat_stop', sessionId, conversationId }).success).toBe(false);
    expect(cosManageSchema.safeParse({ action: 'project_color', projectId: '12345678-1234-4234-8234-123456789abc', color: 'blue' }).success).toBe(true);
    expect(cosManageSchema.safeParse({ action: 'project_color', projectId: '12345678-1234-4234-8234-123456789abc', color: 'red' }).success).toBe(false);
  });

  it('pins redacted skill pages to a revision without splitting Unicode or exposing tokens', () => {
    const body = 'x'.repeat(7999) + '😀\nAuthorization: Bearer ghp_' + 'a'.repeat(36);
    const first = skillBodyPage(body, 0);
    expect(first.text).toHaveLength(7999);
    expect(first.nextOffset).toBe(7999);
    const second = skillBodyPage(body, first.nextOffset!, first.revision);
    expect(second.text.startsWith('😀')).toBe(true);
    expect(second.text).not.toContain('ghp_' + 'a'.repeat(36));
    expect(second.nextOffset).toBeNull();
    expect(() => skillBodyPage(body, 8000, first.revision)).toThrow(/offset/);
    expect(() => skillBodyPage(body, 7999)).toThrow(/revision/);
    expect(() => skillBodyPage('changed' + body, 7999, first.revision)).toThrow(/changed/);
  });

  it('projects allowlisted metadata instead of exposing plugin configuration or errors', () => {
    const snapshot = {
      schemaRevision: 2, catalog: [], plugins: [{
        id: 'p', name: 'Test', version: '1', enabled: true, status: 'error',
        source: { kind: 'remote', url: 'https://user:password@example.com' },
        config: { apiKey: 'raw-secret-value' }, credentialKeys: ['key'],
        error: 'raw-secret-error', tools: [{ name: 'test', exposedName: 'test', enabled: true, description: 'private' }]
      }]
    } as unknown as PluginSnapshot;
    const result = pluginInventory(snapshot);
    expect(result.installed[0]).toMatchObject({ id: 'p', status: 'error', hasError: true, toolCount: 1 });
    const serialized = JSON.stringify(result);
    for (const value of ['raw-secret', 'password', 'credentialKeys', 'private', 'apiKey']) expect(serialized).not.toContain(value);
  });
});
