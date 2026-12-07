import { z } from 'zod';
import { getConfig } from '../config.js';
import { getProject } from '../projects.js';
import { getSession, conversationAttachment } from '../session/store.js';
import { nativeGitHubRepository } from '../github-native.js';
import { currentCaller } from './call-context.js';

export const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const page = z.number().int().min(1).max(100).default(1);
export const branch = z.string().min(1).max(200).refine(value =>
  /^[A-Za-z0-9_./-]+$/.test(value) && !value.includes('..') &&
  value.split('/').every(part => part.length && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')),
  'Invalid branch name');
export const workBranch = branch.refine(value => value.startsWith('cos/') && value.length > 4, 'Use an isolated cos/ branch');
export const filePath = z.string().min(1).max(1000).refine(value =>
  !value.includes('\\') && !/[\u0000-\u001f\u007f]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..' && part.toLowerCase() !== '.git'),
  'Use a repository-relative file path');
export const safeEditPath = filePath.refine(value => !/^\.github\/workflows(?:\/|$)/i.test(value) && !/^\.gitmodules$/i.test(value),
  'V1 does not edit workflow files or submodule configuration');

/** Authority comes only from the proven conversation's current catalog record. */
export async function githubScope(sessionToolsLive: boolean, readOnly: boolean, permission: 'read' | 'write' | 'actions' = 'read') {
  const caller = currentCaller();
  if (!sessionToolsLive || !caller.sessionId || !caller.conversationId ||
      await conversationAttachment(caller.conversationId, caller.sessionId) !== 'current') return null;
  const session = await getSession(caller.sessionId);
  const project = session?.projectId ? await getProject(session.projectId) : null;
  if (!project?.githubOnly || !project.github || project.ungrouped)
    throw new Error('Open a chat in a GitHub-only CoS project.');
  if (!project.githubNative)
    throw new Error('This project has no optional native CoS GitHub binding. Use the connected GitHub tool/plugin in ChatGPT for repository access. To enable native automation, connect the same repository in the CoS repository picker; existing chats are preserved.');
  if (permission !== 'read' && (readOnly || getConfig().readOnly))
    throw new Error('CoS Read-only mode blocks GitHub mutations.');
  // Preserve restricted grants from older installations until the user explicitly re-links.
  if (permission !== 'read' && !project.githubNative[permission])
    throw new Error('This repository has a legacy restricted grant. Re-link it in the CoS repository picker to enable all supported GitHub operations.');
  return { projectId: project.id, url: project.github, binding: project.githubNative };
}

/** Recheck local permission and account/repository scope immediately before mutations. */
export async function githubMutationScope(sessionToolsLive: boolean, readOnly: boolean, permission: 'write' | 'actions',
  selected: NonNullable<Awaited<ReturnType<typeof githubScope>>>) {
  const live = await githubScope(sessionToolsLive, readOnly, permission);
  if (!live || live.projectId !== selected.projectId || live.url !== selected.url ||
      live.binding.accountId !== selected.binding.accountId || live.binding.repositoryId !== selected.binding.repositoryId)
    throw new Error('CoS repository or chat changed. No new write was attempted.');
  return nativeGitHubRepository(live.url, live.binding);
}
