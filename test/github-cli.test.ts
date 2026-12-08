import { expect, it, vi } from 'vitest';
import { GitHubCliService, githubCliEnvironment } from '../src/main/github-cli.js';

const success = (value: unknown) => ({ code: 0, stdout: JSON.stringify(value), stderr: '' });
const denied = { code: 1, stdout: '', stderr: 'secret-output-not-for-renderer' };
const user = { id: 7, login: 'owner' };
const repo = { id: 42, full_name: 'Owner/Private', html_url: 'https://github.com/Owner/Private', private: true, default_branch: 'main' };
const ready = [{ login: 'owner', active: true, state: 'success' }];
const make = () => {
  const runner = vi.fn(async (_args: string[]) => success(null));
  const service = new GitHubCliService(runner);
  return { runner, service };
};
it('distinguishes missing CLI, absent saved login, unavailable GitHub and verified account', async () => {
  const { runner, service } = make();
  runner.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  expect(await service.status()).toEqual({ state: 'missing', accounts: [] });
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success([])).mockResolvedValueOnce(denied);
  expect(await service.status()).toEqual({ state: 'signed-out', accounts: [] });
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(ready)).mockResolvedValueOnce(denied);
  expect(await service.status()).toEqual({ state: 'unavailable', accounts: [{ login: 'owner', active: true }] });
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(ready)).mockResolvedValueOnce(success(user));
  expect(await service.status()).toEqual({ state: 'ready', account: { accountId: 7, login: 'owner' }, accounts: [{ login: 'owner', active: true }] });
  expect(runner.mock.calls.every(([args]) => !args.includes('--show-token') && !args.includes('token'))).toBe(true);
});
it('ignores ambient GitHub token and repository overrides while preserving PATH and saved configuration', () => {
  const env = githubCliEnvironment({ PATH: '/bin', GH_CONFIG_DIR: '/config', GH_TOKEN: 'secret', github_token: 'secret2', GH_HOST: 'other', GH_REPO: 'other/repo', GH_DEBUG: 'api', GH_FORCE_TTY: '1' });
  expect(env).toMatchObject({ PATH: '/bin', GH_CONFIG_DIR: '/config', GH_PROMPT_DISABLED: '1' });
  for (const key of ['GH_TOKEN', 'github_token', 'GH_HOST', 'GH_REPO', 'GH_DEBUG', 'GH_FORCE_TTY']) expect(env[key]).toBeUndefined();
});
it('lists private repositories with account checks and verifies exact numeric identities', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success([repo])).mockResolvedValueOnce(success(user));
  expect(await service.repositories(7, 2)).toEqual({ repositories: [{ id: 42, name: 'Owner/Private', url: repo.html_url, private: true, defaultBranch: 'main' }], hasMore: false });
  expect(runner.mock.calls[1]?.[0]).toContain('user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=2');
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(user));
  expect((await service.verifyRepository(repo.html_url, 7)).binding).toEqual({ accountId: 7, repositoryId: 42 });
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success({ id: 8, login: 'other' }));
  await expect(service.verifyRepository(repo.html_url, 7)).rejects.toThrow(/account changed/);
  const calls = runner.mock.calls.length;
  await expect(service.verifyRepository('https://notgithub.example/Owner/Private', 7)).rejects.toThrow();
  expect(runner.mock.calls.length).toBe(calls);
});
it('does not disclose stderr or accept a renamed or inaccessible repository', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(denied);
  await expect(service.verifyRepository(repo.html_url, 7)).rejects.toThrow('GitHub CLI request failed');
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success({ ...repo, full_name: 'Owner/New', html_url: 'https://github.com/Owner/New' }));
  await expect(service.verifyRepository(repo.html_url, 7)).rejects.toThrow(/identity changed/);
});
it('watches exact account and repo IDs and refuses replacement repositories', async () => {
  const { runner, service } = make();
  const binding = { accountId: 7, repositoryId: 42 };
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success({ status: 'completed', conclusion: 'success' })).mockResolvedValueOnce(success(user));
  expect(await service.inspectRun(repo.html_url, binding, '1234')).toEqual({ status: 'completed', conclusion: 'success' });
  expect(runner.mock.calls[2]?.[0]).toContain('repos/Owner/Private/actions/runs/1234');
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success({ ...repo, id: 43 }));
  await expect(service.inspectRun(repo.html_url, binding, '1234')).rejects.toThrow(/identity changed/);
});
it('captures only the device code, supports cancellation, and verifies login after exit', async () => {
  const runner = vi.fn(async (_args: string[]) => success(null));
  let output: (text: string) => void = () => undefined;
  let exit: (success: boolean) => void = () => undefined;
  const cancel = vi.fn();
  const service = new GitHubCliService(runner, (onText, onExit) => { output = onText; exit = onExit; return { cancel }; });
  const start = await service.startLogin();
  if (start.state !== 'pending') throw new Error('expected pending');
  output('First copy your one-time co'); output('de: ABCD-EFGH\nrandom-secret-text');
  expect(await service.pollLogin(start.attemptId)).toEqual({ state: 'pending', attemptId: start.attemptId, userCode: 'ABCD-EFGH' });
  service.cancelLogin(start.attemptId);
  expect(cancel).toHaveBeenCalledOnce();
  exit(true);
  expect(await service.pollLogin(start.attemptId)).toEqual({ state: 'failed' });
  const next = await service.startLogin();
  if (next.state !== 'pending') throw new Error('expected pending');
  exit(true);
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(ready)).mockResolvedValueOnce(success(user));
  expect(await service.pollLogin(next.attemptId)).toMatchObject({ state: 'finished', status: { state: 'ready', account: { accountId: 7 } } });
});
it('switches only a saved account and uses exact host and username for logout', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(ready)).mockResolvedValueOnce(success(user));
  await expect(service.switchAccount('unknown')).rejects.toThrow(/existing GitHub CLI account/);
  expect(runner.mock.calls.some(([args]) => args.includes('switch'))).toBe(false);
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(ready)).mockResolvedValueOnce(success(user))
    .mockResolvedValueOnce(success(null)).mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success([])).mockResolvedValueOnce(denied);
  expect(await service.logout('owner')).toEqual({ state: 'signed-out', accounts: [] });
  expect(runner).toHaveBeenCalledWith(['auth', 'logout', '--hostname', 'github.com', '--user', 'owner']);
});

it('accepts enterprise-managed usernames and returns the same result on concurrent successful polls', async () => {
  const runner = vi.fn(async (_args: string[]) => success(null));
  let exit: (success: boolean) => void = () => undefined;
  const service = new GitHubCliService(runner, (_output, finish) => { exit = finish; return { cancel: vi.fn() }; });
  const start = await service.startLogin();
  if (start.state !== 'pending') throw new Error('expected pending');
  exit(true);
  const managed = { id: 7, login: 'owner_company' };
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success([{ login: managed.login, active: true, state: 'success' }])).mockResolvedValueOnce(success(managed));
  const [first, second] = await Promise.all([service.pollLogin(start.attemptId), service.pollLogin(start.attemptId)]);
  expect(first).toMatchObject({ state: 'finished', status: { state: 'ready', account: { login: managed.login } } });
  expect(second).toEqual(first);
  expect(runner).toHaveBeenCalledTimes(3);
});
it('reports a missing login executable immediately without exposing the process error', async () => {
  const service = new GitHubCliService(undefined, () => { throw new Error('private error output'); });
  expect(await service.startLogin()).toEqual({ state: 'failed' });
});

it('returns bounded dashboard data and distinguishes unavailable sections from empty lists', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success([{ label: 'main', detail: 'abcdef123456', ref: 'main' }]))
    .mockResolvedValueOnce(success([])).mockResolvedValueOnce(denied)
    .mockResolvedValueOnce(success([])).mockResolvedValueOnce(success([]))
    .mockResolvedValueOnce(success([{ label: 'CI', detail: 'in_progress · main', ref: '1234' }]))
    .mockResolvedValueOnce(success([])).mockResolvedValueOnce(success(user));
  const result = await service.dashboard(repo.html_url, 7, 42);
  expect(result.sections).toHaveLength(7);
  expect(result.sections.find(row => row.section === 'pulls')).toMatchObject({ unavailable: true, rows: [] });
  expect(result.sections.find(row => row.section === 'runs')).toMatchObject({ unavailable: false, rows: [{ ref: '1234' }] });
  expect(runner.mock.calls.filter(([args]) => args.some(arg => arg.startsWith('repos/'))).every(([args]) => args.some(arg => arg.startsWith('repos/Owner/Private')))).toBe(true);
});
it('constructs dashboard links from the project URL, rejecting arbitrary hosts and path traversal', async () => {
  const { githubDashboardUrl } = await import('../src/main/github-cli.js');
  expect(githubDashboardUrl(repo.html_url, 'runs', '1234')).toBe(repo.html_url + '/actions/runs/1234');
  expect(githubDashboardUrl(repo.html_url, 'branches', 'feature/new')).toBe(repo.html_url + '/tree/feature%2Fnew');
  expect(() => githubDashboardUrl(repo.html_url, 'releases', '../other')).toThrow();
  expect(() => githubDashboardUrl(repo.html_url, 'runs', 'https://attacker.example')).toThrow();
});

it('reads failed jobs and optional bounded failed logs only for the verified repository', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ status: 'completed', conclusion: 'failure' }))
    .mockResolvedValueOnce(success({ total_count: 1, jobs: [{ id: 9, name: 'Tests', status: 'completed', conclusion: 'failure', failedSteps: ['Unit tests'] }] }))
    .mockResolvedValueOnce({ code: 0, stdout: 'a'.repeat(100_000), stderr: '' }).mockResolvedValueOnce(success(user));
  const result = await service.runDiagnostics(repo.html_url, 7, 42, '1234', true);
  expect(result.jobs[0]?.failedSteps).toEqual(['Unit tests']);
  expect(result.failedLog?.length).toBe(64_000);
  expect(runner).toHaveBeenCalledWith(['run', 'view', '1234', '--repo', 'github.com/Owner/Private', '--log-failed']);
  const calls = runner.mock.calls.length;
  await expect(service.runDiagnostics(repo.html_url, 7, 42, '--repo', true)).rejects.toThrow();
  expect(runner.mock.calls.length).toBe(calls);
});

it('rejects invalid repository pages even when called outside IPC', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user));
  await expect(service.repositories(7, 0)).rejects.toThrow(/Invalid GitHub repository page/);
  expect(runner).toHaveBeenCalledTimes(1);
});
