import { z } from 'zod';
import { getConfig } from '../config.js';
import { getProject } from '../projects.js';
import { getSession, conversationAttachment } from '../session/store.js';
import { nativeGitHubRepository, nativeGitHubStatus } from '../github-native.js';
import { githubCli } from '../github-cli.js';
import type { GitHubCliBinding } from '../../shared/github-cli.js';
import type { GitHubNativeBinding } from '../../shared/github-native.js';
import { currentCaller } from './call-context.js';
import { workerReplacementProjectForCaller } from '../agents.js';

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

type GitHubScope =
  | { provider: 'native'; projectId: string; url: string; binding: GitHubNativeBinding }
  | { provider: 'cli'; projectId: string; url: string; binding: GitHubCliBinding; legacyReadOnly: boolean };
const sameBinding = (a: GitHubCliBinding, b: GitHubCliBinding) =>
  a.accountId === b.accountId && a.repositoryId === b.repositoryId;
const reconnect = 'Reconnect the same repository with GitHub CLI in the CoS repository picker; existing chats are preserved.';
const contentUnsupported = 'Use the connected GitHub tool/plugin in ChatGPT for branch, commit and pull request operations on CLI-bound projects.';

/** Authority comes only from the proven conversation's current catalog record.
 * Explicit CLI selection owns reads/actions; a matching legacy grant cannot be bypassed.
 * A legacy-only project with no saved native credential may read through exactly the same
 * pinned CLI identity, but cannot gain mutation authority without an explicit reconnect.
 */
export async function githubScope(sessionToolsLive: boolean, readOnly: boolean, permission: 'read' | 'write' | 'actions' = 'read'): Promise<GitHubScope | null> {
  const caller = currentCaller();
  if (!sessionToolsLive || !caller.sessionId || !caller.conversationId ||
      await conversationAttachment(caller.conversationId, caller.sessionId) !== 'current') return null;
  const session = await getSession(caller.sessionId);
  const project = session?.projectId ? await getProject(session.projectId) : null;
  if (!project?.githubOnly || !project.github || project.ungrouped)
    throw new Error('Open a chat in a GitHub-only CoS project.');
  if (permission !== 'read' && (readOnly || getConfig().readOnly))
    throw new Error('CoS Read-only mode blocks GitHub mutations.');
  const native = project.githubNative, cli = project.githubCli;
  const replacement = workerReplacementProjectForCaller(caller);
  const pinned = cli ?? native;
  if (replacement && (replacement.projectId !== project.id || replacement.url !== project.github ||
      !pinned || !sameBinding(pinned, replacement)))
    throw new Error('REPLACEMENT_SCOPE_CHANGED: the successor cannot act in a different repository/account.');
  const matchingNative = native && (!cli || sameBinding(native, cli)) ? native : undefined;
  if (permission !== 'read' && matchingNative && !matchingNative[permission])
    throw new Error('This repository has a legacy restricted grant. Re-link it in the CoS repository picker to enable all supported GitHub operations.');
  const base = { projectId: project.id, url: project.github };
  if (cli && permission !== 'write') return { ...base, provider: 'cli', binding: cli, legacyReadOnly: false };
  if (cli && permission === 'write') {
    // Preserve the existing content-write path for explicitly linked, matching native credentials.
    // Never select an older different account after a CLI reconnect.
    if (matchingNative && (await nativeGitHubStatus(true))?.accountId === matchingNative.accountId)
      return { ...base, provider: 'native', binding: matchingNative };
    throw new Error(contentUnsupported);
  }
  if (native) {
    const status = await nativeGitHubStatus(true);
    if (status) return { ...base, provider: 'native', binding: native };
    if (permission === 'read') return { ...base, provider: 'cli', binding: { accountId: native.accountId, repositoryId: native.repositoryId }, legacyReadOnly: true };
    throw new Error(reconnect);
  }
  throw new Error('This project has no verified CoS GitHub binding. Use the connected GitHub tool/plugin in ChatGPT for repository access. ' + reconnect);
}

/** Recheck local permission and exact project, account, provider and repository before acting. */
export async function recheckGitHubScope(sessionToolsLive: boolean, readOnly: boolean, permission: 'read' | 'write' | 'actions', selected: GitHubScope) {
  const live = await githubScope(sessionToolsLive, readOnly, permission);
  if (!live || live.projectId !== selected.projectId || live.url !== selected.url ||
      live.provider !== selected.provider || !sameBinding(live.binding, selected.binding) ||
      (live.provider === 'cli' && selected.provider === 'cli' && live.legacyReadOnly !== selected.legacyReadOnly))
    throw new Error('CoS repository or chat changed. Inspect repository state before retrying.');
  return live;
}
export async function githubReadRepository(sessionToolsLive: boolean, readOnly: boolean, selected: GitHubScope) {
  if (selected.provider === 'native') return nativeGitHubRepository(selected.url, selected.binding);
  const revalidate = async () => { await recheckGitHubScope(sessionToolsLive, readOnly, 'read', selected); };
  return githubCli.coreReadRepository(selected.url, selected.binding, revalidate);
}
export async function githubMutationScope(sessionToolsLive: boolean, readOnly: boolean, permission: 'write' | 'actions', selected: GitHubScope) {
  const live = await recheckGitHubScope(sessionToolsLive, readOnly, permission, selected);
  if (live.provider !== 'native') throw new Error(contentUnsupported);
  return nativeGitHubRepository(live.url, live.binding);
}
