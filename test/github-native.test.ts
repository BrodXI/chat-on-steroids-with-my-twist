import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { z } from 'zod';

const secrets = vi.hoisted(() => ({ value: null as string | null, unavailable: false }));
vi.mock('../src/main/secrets.js', () => ({
  getSecret: async () => secrets.value,
  readSecretsFor: async (wanted: (key: string) => boolean) => {
    if (secrets.unavailable) throw new Error('Secure OS credential storage is unavailable');
    return secrets.value && wanted('githubNativeCredential') ? { githubNativeCredential: secrets.value } : {};
  },
  setSecret: async (_key: string, value: string) => { secrets.value = value || null; }
}));
const token = 'github_pat_' + 'x'.repeat(80);
const url = 'https://github.com/Owner/Repo';
const repo = { id: 42, full_name: 'Owner/Repo', private: true, default_branch: 'main', html_url: url, permissions: { push: true } };
const json = (value: unknown) => new Response(JSON.stringify(value), { status: 200 });
const network = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.resetModules(); secrets.value = null; secrets.unavailable = false; network.mockReset(); vi.stubGlobal('fetch', network);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('connects only a fine-grained credential and never exposes it in account metadata', async () => {
  const g = await import('../src/main/github-native.js');
  await expect(g.connectNativeGitHubToken('ghp_' + 'x'.repeat(40))).rejects.toThrow();
  expect(network).not.toHaveBeenCalled();
  network.mockResolvedValueOnce(json({ id: 7, login: 'owner' }));
  expect(await g.connectNativeGitHubToken(token)).toEqual({ accountId: 7, login: 'owner', kind: 'pat' });
  expect(JSON.stringify(await g.nativeGitHubStatus())).not.toContain(token);
  expect(network.mock.calls[0]?.[0]).toBe('https://api.github.com/user');
  expect(network.mock.calls[0]?.[1]?.redirect).toBe('error');
  await g.disconnectNativeGitHub();
  expect(await g.nativeGitHubStatus()).toBeNull();
});

it('pins the account and numeric repository identity; preserves legacy restricted grants', async () => {
  const g = await import('../src/main/github-native.js');
  network.mockResolvedValueOnce(json({ id: 7, login: 'owner' }));
  await g.connectNativeGitHubToken(token);
  await expect(g.nativeGitHubBinding(url, 8)).rejects.toThrow(/account changed/i);
  network.mockResolvedValueOnce(json(repo));
  const binding = await g.nativeGitHubBinding(url, 7);
  expect(binding).toEqual({ accountId: 7, repositoryId: 42, write: true, actions: true });
  network.mockResolvedValueOnce(json({ ...repo, id: 43 }));
  await expect(g.nativeGitHubRepository(url, binding)).rejects.toThrow(/identity changed/i);
  network.mockResolvedValueOnce(json(repo));
  const read = await g.nativeGitHubRepository(url, { ...binding, write: false, actions: false });
  await expect(read.mutate('/git/refs', z.unknown(), 'POST', {})).rejects.toThrow(/disabled/i);
  await expect(read.mutate('/actions/runs/1/cancel', z.unknown(), 'POST', {}, 'actions')).rejects.toThrow(/disabled/i);
  await expect(read.commit('cos/test', 'a'.repeat(40), 'test', [])).rejects.toThrow(/disabled/i);
  expect(network).toHaveBeenCalledTimes(4);
});

it('grants repository writes and workflow actions in one explicit link', async () => {
  const g = await import('../src/main/github-native.js');
  network.mockResolvedValueOnce(json({ id: 7, login: 'owner' }));
  await g.connectNativeGitHubToken(token);
  network.mockResolvedValueOnce(json(repo));
  const binding = await g.nativeGitHubBinding(url, 7);
  network.mockResolvedValueOnce(json(repo));
  const connection = await g.nativeGitHubRepository(url, binding);
  network.mockResolvedValueOnce(json({ ref: 'refs/heads/cos/test' }));
  await connection.mutate('/git/refs', z.unknown(), 'POST', { ref: 'refs/heads/cos/test' });
  network.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await connection.mutate('/actions/workflows/123/dispatches', z.unknown(), 'POST', { ref: 'main' }, 'actions');
  expect(network.mock.calls.slice(-2).map(call => call[0])).toEqual([
    'https://api.github.com/repos/Owner/Repo/git/refs',
    'https://api.github.com/repos/Owner/Repo/actions/workflows/123/dispatches'
  ]);
  network.mockResolvedValueOnce(json({ ...repo, permissions: { push: false } }));
  await expect(g.nativeGitHubBinding(url, 7)).rejects.toThrow(/does not have write access/i);
});

it('uses one atomic expected-head GraphQL commit and refuses after disconnect', async () => {
  const g = await import('../src/main/github-native.js');
  network.mockResolvedValueOnce(json({ id: 7, login: 'owner' }));
  await g.connectNativeGitHubToken(token);
  network.mockResolvedValueOnce(json(repo));
  const connection = await g.nativeGitHubRepository(url, { accountId: 7, repositoryId: 42, write: true, actions: false });
  network.mockResolvedValueOnce(json({ data: { createCommitOnBranch: { commit: { oid: 'b'.repeat(40), url: url + '/commit/' + 'b'.repeat(40) } } } }));
  const result = await connection.commit('cos/test', 'a'.repeat(40), 'Change', [{ path: 'readme.md', content: 'Hello' }]);
  expect(result.oid).toBe('b'.repeat(40));
  const [endpoint, options] = network.mock.calls.at(-1)!;
  expect(endpoint).toBe('https://api.github.com/graphql');
  expect(JSON.parse(String(options?.body)).variables.input).toMatchObject({
    branch: { repositoryNameWithOwner: 'Owner/Repo', branchName: 'cos/test' },
    expectedHeadOid: 'a'.repeat(40), fileChanges: { additions: [{ path: 'readme.md', contents: 'SGVsbG8=' }] }
  });
  await g.disconnectNativeGitHub();
  await expect(connection.commit('cos/test', 'b'.repeat(40), 'Change', [])).rejects.toThrow();
  expect(network).toHaveBeenCalledTimes(3);
});

it('device sign-in returns only the user code, respects polling interval and stores the verified account', async () => {
  const g = await import('../src/main/github-native.js');
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-04T12:00:00Z'));
  network.mockResolvedValueOnce(json({ device_code: 'device-secret-code', user_code: 'ABCD-EFGH',
    verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }));
  const start = await g.beginNativeGitHubSignIn('Iv1.1234567890abcdef');
  expect(start.userCode).toBe('ABCD-EFGH');
  expect(JSON.stringify(start)).not.toContain('device-secret-code');
  expect(await g.pollNativeGitHubSignIn()).toEqual({ state: 'pending', pollAfterMs: 5000 });
  expect(network).toHaveBeenCalledTimes(1);
  vi.setSystemTime(Date.now() + 5000);
  network.mockResolvedValueOnce(json({ error: 'slow_down' }));
  expect(await g.pollNativeGitHubSignIn()).toEqual({ state: 'pending', pollAfterMs: 10000 });
  vi.setSystemTime(Date.now() + 10000);
  network.mockResolvedValueOnce(json({ access_token: 'ghu_' + 'a'.repeat(40) }));
  network.mockResolvedValueOnce(json({ id: 7, login: 'owner' }));
  expect(await g.pollNativeGitHubSignIn()).toEqual({ state: 'connected', account: { accountId: 7, login: 'owner', kind: 'app' } });
});

it('uses a public build-time app ID when none is typed and rejects unconfigured builds', async () => {
  const g = await import('../src/main/github-native.js');
  expect(g.resolveNativeGitHubClientId('', 'Iv1.1234567890abcdef')).toBe('Iv1.1234567890abcdef');
  expect(g.resolveNativeGitHubClientId(' Iv1.abcdef0123456789 ', 'Iv1.1234567890abcdef')).toBe('Iv1.abcdef0123456789');
  expect(() => g.resolveNativeGitHubClientId('', '')).toThrow(/no registered GitHub App client ID/);
  expect(() => g.resolveNativeGitHubClientId('', 'not a client id')).toThrow();
  expect(network).not.toHaveBeenCalled();
});

it('distinguishes missing repository permission from rate limits without exposing a credential', async () => {
  const g = await import('../src/main/github-native.js');
  network.mockResolvedValueOnce(json({ id: 7, login: 'owner' }));
  await g.connectNativeGitHubToken(token);
  network.mockResolvedValueOnce(new Response(null, { status: 403, headers: { 'x-accepted-github-permissions': 'actions=write' } }));
  await expect(g.nativeGitHubBinding(url, 7)).rejects.toThrow(/HTTP 403.*includes this repository.*actions=write/);
  network.mockResolvedValueOnce(new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
  await expect(g.nativeGitHubBinding(url, 7)).rejects.toThrow(/rate limiting/);
  network.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await expect(g.nativeGitHubBinding(url, 7)).rejects.toThrow(/HTTP 404.*installation/);
});

it('includes private repositories on subsequent GitHub App installation pages', async () => {
  const g = await import('../src/main/github-native.js');
  vi.useFakeTimers();
  network.mockResolvedValueOnce(json({ device_code: 'device-secret-code', user_code: 'ABCD-EFGH',
    verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 }));
  await g.beginNativeGitHubSignIn('Iv1.1234567890abcdef');
  vi.setSystemTime(Date.now() + 5000);
  network.mockResolvedValueOnce(json({ access_token: 'ghu_' + 'a'.repeat(40) }));
  network.mockResolvedValueOnce(json({ id: 7, login: 'owner' }));
  await g.pollNativeGitHubSignIn();
  network.mockResolvedValueOnce(json({ installations: [{ id: 1 }] }));
  const first = Array.from({ length: 100 }, (_, i) => ({ ...repo, id: i + 100, private: false,
    full_name: 'Owner/Public' + i, html_url: 'https://github.com/Owner/Public' + i }));
  network.mockResolvedValueOnce(json({ repositories: first }));
  network.mockResolvedValueOnce(json({ repositories: [repo] }));
  const repositories = await g.nativeGitHubRepositories();
  expect(repositories).toHaveLength(101);
  expect(repositories.find(row => row.id === 42)).toMatchObject({ private: true, url });
  expect(network).toHaveBeenCalledWith('https://api.github.com/user/installations/1/repositories?per_page=100&page=2', expect.anything());
});

it('distinguishes device authorization failures from repository access and handles HTTP 429', async () => {
  const g = await import('../src/main/github-native.js');
  network.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(g.beginNativeGitHubSignIn('Iv1.1234567890abcdef')).rejects.toThrow(/device authorization failed/);
  network.mockResolvedValueOnce(new Response(null, { status: 429 }));
  await expect(g.beginNativeGitHubSignIn('Iv1.1234567890abcdef')).rejects.toThrow(/rate limiting/);
});


it('distinguishes positively absent legacy credentials from unavailable secure storage for authority selection', async () => {
  const g = await import('../src/main/github-native.js');
  expect(await g.nativeGitHubStatus(true)).toBeNull();
  secrets.unavailable = true;
  expect(await g.nativeGitHubStatus()).toBeNull();
  await expect(g.nativeGitHubStatus(true)).rejects.toThrow(/credential storage is unavailable/);
  secrets.unavailable = false;
  secrets.value = 'invalid credential';
  await expect(g.nativeGitHubStatus(true)).rejects.toThrow(/invalid/);
  expect(network).not.toHaveBeenCalled();
});
