import { z } from 'zod';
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
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success({ status: 'completed', conclusion: 'success', runAttempt: 2 })).mockResolvedValueOnce(success(user));
  expect(await service.inspectRun(repo.html_url, binding, '1234')).toEqual({ status: 'completed', conclusion: 'success', runAttempt: 2 });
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

const binding = { accountId: 7, repositoryId: 42 };
const run = { id: 1234, repositoryId: 42, status: 'completed', conclusion: 'failure', runAttempt: 2 };
const sha = 'a'.repeat(40);

it('dispatches only an active workflow on the verified branch and checks account before and after POST', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ id: 99, state: 'active' })).mockResolvedValueOnce(success({ name: 'feature/topic', sha }))
    .mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(null)).mockResolvedValueOnce(success(user));
  expect(await service.workflowAction(repo.html_url, binding, { kind: 'dispatch', workflowId: '99', branch: 'feature/topic' })).toEqual({ state: 'accepted' });
  expect(runner.mock.calls[3]?.[0]).toContain('repos/Owner/Private/branches/feature%2Ftopic');
  expect(runner.mock.calls[5]?.[0]).toEqual(['api', '--hostname', 'github.com', '--method', 'POST', 'repos/Owner/Private/actions/workflows/99/dispatches', '--raw-field', 'ref=feature/topic']);
});

it.each([
  { ...run, runAttempt: 3 }, { ...run, conclusion: 'success' },
  { ...run, id: 1235 }, { ...run, repositoryId: 43 }, { ...run, status: 'in_progress' }
])('rejects retry if the exact run or eligible attempt changed (%j)', async changed => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(changed));
  await expect(service.workflowAction(repo.html_url, binding, { kind: 'retry_failed', runId: '1234', runAttempt: 2 })).rejects.toThrow(/no longer available/);
  expect(runner.mock.calls.some(([args]) => args.includes('POST'))).toBe(false);
});

it('retries only the failed jobs of the exact completed run and never retries an ambiguous POST', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(run))
    .mockResolvedValueOnce(success(user)).mockResolvedValueOnce(denied);
  await expect(service.workflowAction(repo.html_url, binding, { kind: 'retry_failed', runId: '1234', runAttempt: 2 })).rejects.toThrow(/could not be confirmed/);
  expect(runner.mock.calls.filter(([args]) => args.includes('POST'))).toEqual([[['api','--hostname','github.com','--method','POST','repos/Owner/Private/actions/runs/1234/rerun-failed-jobs']]]);
});

it('cancels only a currently cancellable run; account changes before POST block the mutation', async () => {
  const { runner, service } = make();
  const active = { ...run, status: 'in_progress', conclusion: null };
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(active))
    .mockResolvedValueOnce(success({ id: 8, login: 'other' }));
  await expect(service.workflowAction(repo.html_url, binding, { kind: 'cancel_run', runId: '1234', runAttempt: 2 })).rejects.toThrow(/account changed/);
  expect(runner.mock.calls.some(([args]) => args.includes('POST'))).toBe(false);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(active))
    .mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(null)).mockResolvedValueOnce(success(user));
  expect(await service.workflowAction(repo.html_url, binding, { kind: 'cancel_run', runId: '1234', runAttempt: 2 })).toEqual({ state: 'accepted' });
  expect(runner).toHaveBeenCalledWith(['api','--hostname','github.com','--method','POST','repos/Owner/Private/actions/runs/1234/cancel']);
});

it('rejects malformed actions and replacement repositories before mutation', async () => {
  const { runner, service } = make();
  await expect(service.workflowAction(repo.html_url, binding, { kind: 'dispatch', workflowId: '99', branch: '../main' })).rejects.toThrow();
  expect(runner).not.toHaveBeenCalled();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success({ ...repo, id: 43 }));
  await expect(service.workflowAction(repo.html_url, binding, { kind: 'cancel_run', runId: '1234', runAttempt: 2 })).rejects.toThrow(/identity changed/);
  expect(runner).toHaveBeenCalledTimes(2);
});

it('reads bounded artifact metadata without downloading archives and rejects wrong-account results', async () => {
  const { runner, service } = make();
  const artifacts = [{ id: 3, name: 'package.zip', sizeBytes: 1024, expired: false, expiresAt: null }];
  const data = { total_count: 21, artifacts };
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(run))
    .mockResolvedValueOnce(success(data)).mockResolvedValueOnce(success(user));
  expect(await service.runArtifacts(repo.html_url, binding, '1234')).toEqual({ artifacts, more: true });
  expect(runner.mock.calls[3]?.[0]).toContain('repos/Owner/Private/actions/runs/1234/artifacts?per_page=20');
  expect(runner.mock.calls.every(([args]) => args.includes('GET'))).toBe(true);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(run))
    .mockResolvedValueOnce(success(data)).mockResolvedValueOnce(success({ id: 8, login: 'other' }));
  await expect(service.runArtifacts(repo.html_url, binding, '1234')).rejects.toThrow(/account changed/);
});

it('verifies branch and immutable commit context, and does not treat a fork PR branch as local', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ name: 'feature/topic', sha })).mockResolvedValueOnce(success(user));
  expect(await service.verifyDevelopmentContext(repo.html_url, binding, 'branch', 'feature/topic')).toMatchObject({ ...binding, kind: 'branch', ref: 'feature/topic', branch: 'feature/topic', headSha: sha });
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success({ sha })).mockResolvedValueOnce(success(user));
  expect(await service.verifyDevelopmentContext(repo.html_url, binding, 'commit', sha)).toMatchObject({ kind: 'commit', headSha: sha });
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ number: 12, sha, branch: 'main', headRepositoryId: 51, baseRepositoryId: 42 })).mockResolvedValueOnce(success(user));
  const pr = await service.verifyDevelopmentContext(repo.html_url, binding, 'pull', '12');
  expect(pr).toMatchObject({ kind: 'pull', ref: '12', headSha: sha });
  expect(pr.branch).toBeUndefined();
});

it('rejects invalid context references, PRs disguised as issues and stale account proof', async () => {
  const { runner, service } = make();
  await expect(service.verifyDevelopmentContext(repo.html_url, binding, 'branch', '../bad')).rejects.toThrow(/Invalid GitHub development context/);
  expect(runner).not.toHaveBeenCalled();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success({ number: 12, isPull: true }));
  await expect(service.verifyDevelopmentContext(repo.html_url, binding, 'issue', '12')).rejects.toThrow(/context changed/);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success({ number: 12, isPull: false })).mockResolvedValueOnce(success({ id: 8, login: 'other' }));
  await expect(service.verifyDevelopmentContext(repo.html_url, binding, 'issue', '12')).rejects.toThrow(/account changed/);
});


it('verifies the requested account after switching and invalidates prior authority', async () => {
  const { runner, service } = make();
  const other = { id: 8, login: 'second' };
  const before = [{ login: 'owner', active: true }, { login: 'second', active: false }];
  const after = [{ login: 'owner', active: false }, { login: 'second', active: true }];
  const oldRevision = service.authorityRevision;
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(before)).mockResolvedValueOnce(success(user))
    .mockResolvedValueOnce(success(null)).mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(after)).mockResolvedValueOnce(success(other));
  expect(await service.switchAccount('second')).toMatchObject({ state: 'ready', account: { accountId: 8, login: 'second' } });
  expect(service.authorityRevision).toBeGreaterThan(oldRevision);
  expect(runner).toHaveBeenCalledWith(['auth', 'switch', '--hostname', 'github.com', '--user', 'second']);
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(after)).mockResolvedValueOnce(success(other))
    .mockResolvedValueOnce(success(null)).mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(after)).mockResolvedValueOnce(success(other));
  await expect(service.switchAccount('owner')).rejects.toThrow(/Could not switch/);
});

it('does not send a workflow mutation after the project binding changes during the queued operation', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ id: 99, state: 'active' })).mockResolvedValueOnce(success({ name: 'main', sha }))
    .mockResolvedValueOnce(success(user));
  const revalidate = vi.fn(async () => { throw new Error('Project reconnected'); });
  await expect(service.workflowAction(repo.html_url, { accountId: 7, repositoryId: 42 }, { kind: 'dispatch', workflowId: '99', branch: 'main' }, revalidate)).rejects.toThrow(/Project reconnected/);
  expect(revalidate).toHaveBeenCalledOnce();
  expect(runner.mock.calls.some(([args]) => args.includes('POST'))).toBe(false);
});


it('resolves a workflow confirmation from the authenticated repository rather than renderer labels', async () => {
  const { runner, service } = make();
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ id: 99, state: 'active', path: '.github/workflows/deploy.yml' })).mockResolvedValueOnce(success(user));
  expect(await service.describeWorkflowAction(repo.html_url, { accountId: 7, repositoryId: 42 }, { kind: 'dispatch', workflowId: '99', branch: 'main' }))
    .toEqual({ login: 'owner', path: '.github/workflows/deploy.yml', branch: 'main' });
  expect(runner.mock.calls.some(([args]) => args.includes('POST'))).toBe(false);
});

it('reads only bounded Core endpoints through the pinned CLI account and repository', async () => {
  const { runner, service } = make();
  const revalidate = vi.fn(async () => undefined);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(user));
  const scoped = await service.coreReadRepository(repo.html_url, binding, revalidate);
  expect(scoped.info).toMatchObject({ id: 42, private: true });
  const before = runner.mock.calls.length;
  for (const suffix of ['/user', '/actions/runs/123/cancel', '/contents/%2E%2E?ref=' + sha,
    '/contents/foo%2Fbar?ref=' + sha, '/branches/main?x=1', 'https://api.github.com/user',
    '/branches/%2E%2E', '/branches?per_page=100&page=1', '/contents/..%2Fprivate?ref=' + sha])
    await expect(scoped.get(suffix, z.unknown())).rejects.toThrow(/Invalid GitHub Core read endpoint/);
  expect(runner).toHaveBeenCalledTimes(before);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ name: 'feature/topic' }))
    .mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(user));
  expect(await scoped.get('/branches/feature%2Ftopic', z.object({ name: z.string() }))).toEqual({ name: 'feature/topic' });
  expect(runner).toHaveBeenCalledWith(['api','--hostname','github.com','--method','GET','repos/Owner/Private/branches/feature%2Ftopic']);
  expect(revalidate).toHaveBeenCalledTimes(3);
});

it('does not return private Core read data after account or repository authority changes', async () => {
  const { runner, service } = make();
  const revalidate = vi.fn(async () => undefined);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(user));
  const scoped = await service.coreReadRepository(repo.html_url, binding, revalidate);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success({ secret: 'private content' }))
    .mockResolvedValueOnce(success({ id: 8, login: 'other' }));
  await expect(scoped.get('/contents/private.md?ref=' + sha, z.unknown())).rejects.toThrow(/account changed/);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success({ ...repo, id: 43 }));
  await expect(scoped.get('/branches?per_page=25&page=1', z.unknown())).rejects.toThrow(/identity changed/);
  const reads = runner.mock.calls.filter(([args]) => args.includes('repos/Owner/Private/branches?per_page=25&page=1'));
  expect(reads).toHaveLength(0);
});

it('revalidates local project authority before any Core read and before exposing its result', async () => {
  const { runner, service } = make();
  const revalidate = vi.fn(async () => undefined);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(user));
  const scoped = await service.coreReadRepository(repo.html_url, binding, revalidate);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo));
  revalidate.mockRejectedValueOnce(new Error('Project reconnected'));
  await expect(scoped.get('/branches?per_page=25&page=1', z.unknown())).rejects.toThrow(/Project reconnected/);
  expect(runner.mock.calls.some(([args]) => args.includes('repos/Owner/Private/branches?per_page=25&page=1'))).toBe(false);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo))
    .mockResolvedValueOnce(success([])).mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(user));
  revalidate.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Chat moved'));
  await expect(scoped.get('/branches?per_page=25&page=1', z.unknown())).rejects.toThrow(/Chat moved/);
});

it('does not launch queued device login after an unconditional window-close or quit cancellation', async () => {
  const runner = vi.fn(async (_args: string[]) => success(null));
  const launch = vi.fn(() => ({ cancel: vi.fn() }));
  const service = new GitHubCliService(runner, launch);
  const queued = service.startLogin();
  service.cancelLogin();
  expect(await queued).toEqual({ state: 'failed' });
  expect(launch).not.toHaveBeenCalled();
  expect(await service.startLogin()).toMatchObject({ state: 'pending' });
  expect(launch).toHaveBeenCalledOnce();
  service.cancelLogin();
});

it('invalidates a Core read capability after an app-controlled account transition even if the same account returns', async () => {
  const { runner, service } = make();
  const revalidate = vi.fn(async () => undefined);
  runner.mockResolvedValueOnce(success(user)).mockResolvedValueOnce(success(repo)).mockResolvedValueOnce(success(user));
  const scoped = await service.coreReadRepository(repo.html_url, binding, revalidate);
  runner.mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(ready)).mockResolvedValueOnce(success(user))
    .mockResolvedValueOnce(success(null)).mockResolvedValueOnce(success('gh')).mockResolvedValueOnce(success(ready)).mockResolvedValueOnce(success(user));
  await service.switchAccount('owner');
  const before = runner.mock.calls.length;
  await expect(scoped.get('/branches?per_page=25&page=1', z.unknown())).rejects.toThrow(/account changed/);
  expect(runner).toHaveBeenCalledTimes(before);
});
