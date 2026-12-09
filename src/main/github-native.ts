/**
 * Native GitHub account connection. All tokens and device codes stay in the main process;
 * no arbitrary URL, API proxy, credential getter or shell command is exposed to the renderer/MCP.
 */
import { z } from 'zod';
import { getSecret, readSecretsFor, setSecret } from './secrets.js';
import { parseGitHubRepository } from './github-project.js';
import type { GitHubAccountView, GitHubRepoChoice, GitHubNativeBinding } from '../shared/github-native.js';
import { REGISTERED_GITHUB_APP_CLIENT_ID } from './github-app-registration.js';

const SLOT = 'githubNativeCredential' as const;
const token = z.string().min(20).max(512).regex(/^(?:ghu_|github_pat_)[A-Za-z0-9_]+$/);
const client = z.string().trim().min(10).max(100).regex(/^[A-Za-z0-9.]+$/);
// Public identifier only. Never embed a GitHub App client secret or private key.
declare const __COS_GITHUB_APP_CLIENT_ID__: string;
export function resolveNativeGitHubClientId(override = '', configured = (typeof __COS_GITHUB_APP_CLIENT_ID__ === 'string' ? __COS_GITHUB_APP_CLIENT_ID__ : '') || REGISTERED_GITHUB_APP_CLIENT_ID): string {
  const value = override.trim() || configured.trim();
  if (!value) throw new Error('This build has no registered GitHub App client ID. Configure the public app ID under Advanced, or use the connected ChatGPT GitHub tool.');
  return client.parse(value);
}
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const userSchema = z.object({ id, login: z.string().min(1).max(100) });
const credentialSchema = z.object({ token, account: userSchema, kind: z.enum(['app', 'pat']),
  clientId: client.optional(), expiresAt: z.number().optional(),
  refresh: z.string().min(20).max(512).regex(/^ghr_[A-Za-z0-9_]+$/).optional(),
  refreshExpiresAt: z.number().optional() });
type Credential = z.infer<typeof credentialSchema>;
const repoSchema = z.object({ id, full_name: z.string(), private: z.boolean(), default_branch: z.string(),
  html_url: z.string(), permissions: z.object({ push: z.boolean().optional() }).optional() });
type Repo = z.infer<typeof repoSchema>;
type Method = 'GET' | 'POST' | 'PATCH';
const API = 'https://api.github.com';
const MAX_BODY = 4 * 1024 * 1024;
const now = () => Date.now();
let authTail: Promise<unknown> = Promise.resolve();
function serial<T>(operation: () => Promise<T>): Promise<T> {
  const next = authTail.then(operation);
  authTail = next.catch(() => undefined);
  return next;
}

async function jsonResponse(response: Response, purpose: 'api' | 'oauth'): Promise<unknown> {
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const prefix = 'GitHub request failed (HTTP ' + response.status + '). ';
    if (response.status === 429 || (response.status === 403 && (response.headers.get('x-ratelimit-remaining') === '0' || response.headers.has('retry-after'))))
      throw new Error(prefix + 'GitHub is rate limiting requests. Retry after the limit resets.');
    if (purpose === 'oauth') throw new Error(prefix + 'GitHub device authorization failed. Verify the GitHub App client ID and that device flow is enabled, then sign in again.');
    if (response.status === 401) throw new Error(prefix + 'The saved GitHub credential is invalid or expired. Sign in again.');
    if (response.status === 403 || response.status === 404) {
      const accepted = response.headers.get('x-accepted-github-permissions') ?? '';
      const required = /^[a-zA-Z0-9_=:;, ]{1,200}$/.test(accepted) ? ' GitHub reports accepted permissions: ' + accepted + '.' : '';
      throw new Error(prefix + 'Verify the GitHub App installation or fine-grained token includes this repository and the permissions required by this operation.' + required + ' For source work, the connected ChatGPT GitHub tool is independent.');
    }
    throw new Error(prefix + 'Check account access, permissions and rate limits.');
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY) throw new Error('GitHub response exceeded the size limit. Request a smaller result.');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => undefined); }
  if (!bytes) return null;
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new Error('GitHub returned an invalid response'); }
}

async function requestJson(url: string, init: RequestInit, purpose: 'api' | 'oauth' = 'api'): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new Error('GitHub request unavailable or timed out. For writes, inspect GitHub before retrying.');
  }
  return jsonResponse(response, purpose);
}

async function api<T extends z.ZodType>(credential: string, path: string, schema: T,
  method: Method = 'GET', body?: unknown): Promise<z.output<T>> {
  // Callers use only internal endpoints, with each variable path segment encoded.
  const url = new URL(API + path);
  if (!path.startsWith('/') || url.origin !== API || url.username || url.password || url.hash)
    throw new Error('Invalid GitHub endpoint');
  const raw = await requestJson(url.href, { method, headers: { Accept: 'application/vnd.github+json',
    Authorization: 'Bearer ' + credential, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Chat-On-Steroids',
    ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const result = schema.safeParse(raw);
  if (!result.success) throw new Error('GitHub returned an unexpected response');
  return result.data;
}

async function oauth(endpoint: 'device/code' | 'oauth/access_token', fields: Record<string, string>): Promise<unknown> {
  return requestJson('https://github.com/login/' + endpoint, {
    method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields)
  }, 'oauth');
}

const oauthToken = z.object({ access_token: token, expires_in: z.number().int().positive().optional(),
  refresh_token: credentialSchema.shape.refresh, refresh_token_expires_in: z.number().int().positive().optional() });
async function saveAppToken(raw: unknown, clientId: string, expectedAccount?: number): Promise<Credential> {
  const result = oauthToken.safeParse(raw);
  if (!result.success || !result.data.access_token.startsWith('ghu_')) throw new Error('GitHub sign-in expired or was refused. Connect again.');
  const data = result.data;
  const account = await api(data.access_token, '/user', userSchema);
  if (expectedAccount !== undefined && account.id !== expectedAccount) throw new Error('GitHub account changed. Connect again.');
  const saved: Credential = { token: data.access_token, kind: 'app', account, clientId,
    expiresAt: data.expires_in ? now() + data.expires_in * 1000 : undefined,
    refresh: data.refresh_token, refreshExpiresAt: data.refresh_token_expires_in ? now() + data.refresh_token_expires_in * 1000 : undefined };
  await setSecret(SLOT, JSON.stringify(saved));
  return saved;
}

async function loadCredential(requireReadable = false): Promise<Credential | null> {
  // A degraded empty status view is not evidence that a credential is absent.
  const raw = requireReadable ? (await readSecretsFor(key => key === SLOT))[SLOT] : await getSecret(SLOT);
  if (!raw) return null;
  try { return credentialSchema.parse(JSON.parse(raw)); }
  catch { throw new Error('Saved GitHub connection is invalid. Disconnect and connect again.'); }
}

async function currentCredential(): Promise<Credential> {
  return serial(async () => {
    const saved = await loadCredential();
    if (!saved) throw new Error('Connect GitHub in the repository picker first.');
    if (!saved.expiresAt || saved.expiresAt > now() + 60_000) return saved;
    if (!saved.clientId || !saved.refresh || (saved.refreshExpiresAt && saved.refreshExpiresAt <= now()))
      throw new Error('GitHub sign-in expired. Connect again.');
    return saveAppToken(await oauth('oauth/access_token', { client_id: saved.clientId,
      grant_type: 'refresh_token', refresh_token: saved.refresh }), saved.clientId, saved.account.id);
  });
}

const view = (saved: Credential): GitHubAccountView => ({ login: saved.account.login, accountId: saved.account.id, kind: saved.kind });
export async function nativeGitHubStatus(requireReadable = false): Promise<GitHubAccountView | null> {
  // Status is local metadata, not a claim that the token is still valid at GitHub.
  // Authority selection requires an authoritative readable store, not the UI's degraded empty view.
  const saved = await loadCredential(requireReadable);
  return saved ? view(saved) : null;
}

let pending: { clientId: string; deviceCode: string; userCode: string; expiresAt: number; interval: number; nextPoll: number } | null = null;
export function beginNativeGitHubSignIn(clientId = ''): Promise<{ userCode: string; expiresAt: number; pollAfterMs: number }> {
  return serial(async () => {
    pending = null;
    const clean = resolveNativeGitHubClientId(clientId);
    const response = z.object({ device_code: z.string().min(10).max(512), user_code: z.string().min(4).max(32),
      verification_uri: z.literal('https://github.com/login/device'), expires_in: z.number().int().positive(),
      interval: z.number().int().positive() }).safeParse(await oauth('device/code', { client_id: clean }));
    if (!response.success) throw new Error('GitHub device sign-in is unavailable. Check the GitHub App client ID and enable device flow.');
    const data = response.data;
    const interval = Math.max(5, data.interval) * 1000;
    pending = { clientId: clean, deviceCode: data.device_code, userCode: data.user_code,
      expiresAt: now() + data.expires_in * 1000, interval, nextPoll: now() + interval };
    return { userCode: pending.userCode, expiresAt: pending.expiresAt, pollAfterMs: interval };
  });
}
export function pollNativeGitHubSignIn(): Promise<{ state: 'pending'; pollAfterMs: number } | { state: 'connected'; account: GitHubAccountView }> {
  return serial(async () => {
    const attempt = pending;
    if (!attempt || attempt.expiresAt <= now()) { pending = null; throw new Error('GitHub sign-in expired. Start again.'); }
    if (attempt.nextPoll > now()) return { state: 'pending', pollAfterMs: attempt.nextPoll - now() };
    attempt.nextPoll = now() + attempt.interval;
    const raw = await oauth('oauth/access_token', { client_id: attempt.clientId, device_code: attempt.deviceCode,
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code' });
    const error = z.object({ error: z.string() }).safeParse(raw);
    if (error.success) {
      if (error.data.error === 'slow_down') { attempt.interval += 5000; attempt.nextPoll = now() + attempt.interval; }
      if (error.data.error === 'slow_down' || error.data.error === 'authorization_pending')
        return { state: 'pending', pollAfterMs: attempt.interval };
      pending = null;
      throw new Error('GitHub sign-in expired or was refused. Connect again.');
    }
    pending = null;
    return { state: 'connected', account: view(await saveAppToken(raw, attempt.clientId)) };
  });
}
export function cancelNativeGitHubSignIn(): Promise<void> { return serial(async () => { pending = null; }); }

/** Optional bring-your-own fine-grained token; never accept classic tokens or passwords. */
export function connectNativeGitHubToken(value: string): Promise<GitHubAccountView> {
  return serial(async () => {
    const parsed = token.safeParse(value.trim());
    if (!parsed.success || !parsed.data.startsWith('github_pat_')) throw new Error('Enter a fine-grained GitHub personal access token.');
    const account = await api(parsed.data, '/user', userSchema);
    const saved: Credential = { kind: 'pat', token: parsed.data, account };
    await setSecret(SLOT, JSON.stringify(saved));
    pending = null;
    return view(saved);
  });
}

export function disconnectNativeGitHub(): Promise<void> {
  return serial(async () => { pending = null; await setSecret(SLOT, ''); });
}
function repositoryPath(url: string): string {
  const canonical = parseGitHubRepository(url).url;
  return '/repos/' + canonical.slice('https://github.com/'.length);
}
function repoChoice(repo: Repo): GitHubRepoChoice {
  const url = parseGitHubRepository(repo.html_url).url;
  if (url.slice('https://github.com/'.length).toLowerCase() !== repo.full_name.toLowerCase())
    throw new Error('GitHub repository identity did not match');
  return { id: repo.id, name: repo.full_name, url, private: repo.private, defaultBranch: repo.default_branch };
}

/** Bounded account picker. Entering a repo URL also works for repositories outside the first page(s). */
export async function nativeGitHubRepositories(): Promise<GitHubRepoChoice[]> {
  const saved = await currentCredential();
  const rows: Repo[] = [];
  if (saved.kind === 'pat') {
    for (let page = 1; page <= 3; page++) {
      const found = await api(saved.token, '/user/repos?per_page=100&sort=updated&page=' + page, z.array(repoSchema));
      rows.push(...found);
      if (found.length < 100) break;
    }
  } else {
    const installations = await api(saved.token, '/user/installations?per_page=30', z.object({ installations: z.array(z.object({ id })) }));
    for (const installation of installations.installations.slice(0, 10)) {
      for (let page = 1; page <= 3 && rows.length < 300; page++) {
        const found = await api(saved.token, '/user/installations/' + installation.id + '/repositories?per_page=100&page=' + page, z.object({ repositories: z.array(repoSchema) }));
        rows.push(...found.repositories.slice(0, 300 - rows.length));
        if (found.repositories.length < 100) break;
      }
      if (rows.length >= 300) break;
    }
  }
  return [...new Map(rows.map(row => [row.id, repoChoice(row)])).values()].slice(0, 300);
}

export async function nativeGitHubBinding(url: string, accountId: number): Promise<GitHubNativeBinding> {
  const saved = await currentCredential();
  if (saved.account.id !== accountId) throw new Error('GitHub account changed. Select the repository again.');
  const repo = await api(saved.token, repositoryPath(url), repoSchema);
  const choice = repoChoice(repo);
  if (choice.url.toLowerCase() !== parseGitHubRepository(url).url.toLowerCase()) throw new Error('GitHub repository identity changed. Select the repository again.');
  if (repo.permissions?.push === false) throw new Error('Your GitHub account does not have write access to this repository.');
  // Explicitly linking a repository grants all supported repository operations.
  return { accountId: saved.account.id, repositoryId: repo.id, write: true, actions: true };
}

/** Capability object for one verified account and repository. No token is returned. */
export async function nativeGitHubRepository(url: string, binding: GitHubNativeBinding) {
  const saved = await currentCredential();
  if (saved.account.id !== binding.accountId) throw new Error('This repository is linked to another GitHub account. Reconnect it explicitly.');
  const path = repositoryPath(url);
  const repo = await api(saved.token, path, repoSchema);
  const choice = repoChoice(repo);
  if (repo.id !== binding.repositoryId || choice.url.toLowerCase() !== parseGitHubRepository(url).url.toLowerCase())
    throw new Error('GitHub repository identity changed. Reconnect it explicitly.');
  return {
    info: choice,
    get: <T extends z.ZodType>(suffix: string, schema: T) => api(saved.token, path + suffix, schema),
    mutate: async <T extends z.ZodType>(suffix: string, schema: T, method: 'POST' | 'PATCH', body: unknown, permission: 'write' | 'actions' = 'write') => {
      if (!binding[permission]) throw new Error('Repository mutation is disabled in CoS.');
      // Refuse if the user switched accounts/disconnected while a tool was preparing a write.
      const latest = await currentCredential();
      if (latest.token !== saved.token || latest.account.id !== binding.accountId)
        throw new Error('GitHub connection changed. Inspect repository state before retrying.');
      return api(saved.token, path + suffix, schema, method, body);
    },
    commit: async (branch: string, expectedHeadOid: string, message: string, files: { path: string; content: string }[]) => {
      if (!binding.write || !branch.startsWith('cos/') || branch === choice.defaultBranch) throw new Error('Repository writes are disabled for this branch in CoS.');
      const latest = await currentCredential();
      if (latest.token !== saved.token || latest.account.id !== binding.accountId)
        throw new Error('GitHub connection changed. Inspect repository state before retrying.');
      const result = await api(saved.token, '/graphql', z.object({ data: z.object({ createCommitOnBranch: z.object({ commit: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/), url: z.string() }) }).nullable() }).nullable().optional(), errors: z.array(z.unknown()).optional() }), 'POST', {
        query: 'mutation CoSCommit($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid url } } }',
        variables: { input: { branch: { repositoryNameWithOwner: choice.name, branchName: branch }, expectedHeadOid, message: { headline: message }, fileChanges: { additions: files.map(file => ({ path: file.path, contents: Buffer.from(file.content, 'utf8').toString('base64') })) } } }
      });
      if (result.errors?.length || !result.data?.createCommitOnBranch) throw new Error('GitHub rejected the commit. Check the branch head, permissions and rules before retrying.');
      return result.data.createCommitOnBranch.commit;
    }
  };
}
