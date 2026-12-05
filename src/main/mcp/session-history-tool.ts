import { z } from 'zod';
import { currentCaller } from './call-context.js';
import { failIdentity, guard, ok, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { conversationAttachment } from '../session/store.js';
import { getConfig } from '../config.js';
import { querySessionHistory } from '../session/emergency-history.js';

export function registerSessionHistory(reg: SurfaceRegistrar): void {
  reg.register('history_read', toolDeclaration('history_read', () => ({
    description: 'Read only your own CoS session’s recorded history across compactions. recent or search(query), optionally before a returned position; read(seq, field, offset) returns exact retained text in chunks. Use for missing recovery context.',
    inputSchema: z.object({
      action: z.enum(['recent', 'search', 'read']),
      query: z.string().max(300).optional(),
      before: z.number().int().positive().optional(),
      seq: z.number().int().positive().optional(),
      field: z.enum(['message', 'args', 'result']).optional(),
      offset: z.number().int().min(0).optional()
    }).strict(),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), input => guard('history_read', async () => {
    if (!reg.sessionToolsLive || !getConfig().sessions.record) return reg.featureDisabled('Session recording', 'Settings → Chat');
    const { sessionId, conversationId } = currentCaller();
    if (!sessionId || !conversationId || await conversationAttachment(conversationId, sessionId) !== 'current')
      return failIdentity('Exact current session identity is required to read recorded history.');
    const result = await querySessionHistory(sessionId, input);
    if (!getConfig().sessions.record || await conversationAttachment(conversationId, sessionId) !== 'current')
      return failIdentity('The session changed before history could be delivered.');
    return ok(result);
  }));
}
