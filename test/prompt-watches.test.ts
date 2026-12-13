import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { makeTempDir, removeTempDir } from './helpers.js';
import type { GitHubWatchStatus, WatchDeps, WatchInputSnapshot } from '../src/main/prompt-watches.js';

const SESSION = '2026-11-11-watch-session';
const OTHER = '2026-11-11-other-session';
let dir: string;
beforeEach(async () => {
  vi.resetModules();
  dir = await makeTempDir('cos-prompt-watches-');
  (await import('../src/main/durable.js')).initDurableStore(dir);
});
afterEach(async () => { await removeTempDir(dir); });

async function setup() {
  const watches = await import('../src/main/prompt-watches.js');
  const queued: Array<Parameters<WatchDeps['enqueue']>[0]> = [];
  const inputs: WatchInputSnapshot[] = [];
  const inspectGithub = vi.fn(async (): Promise<GitHubWatchStatus> =>
    ({ status: 'in_progress', conclusion: null }));
  const deps: WatchDeps = {
    session: async id => ({ id, conversationId: 'this-conversation', activeTurnId: null }),
    enqueue: vi.fn(async input => { queued.push(input); inputs.push({ id: input.id, state: 'queued' }); }),
    inputs: async () => inputs,
    inspectGithub,
    log: vi.fn()
  };
  return { watches, deps, queued, inputs, inspectGithub };
}

it('sets an interval prompt with no immediate message, then queues one occurrence only', async () => {
  const { watches, deps, queued, inputs } = await setup();
  const start = 1_700_000_000_000;
  const first = await watches.createPromptWatch(SESSION, { kind: 'interval', prompt: 'Check the test', everyMinutes: 5 }, start);
  expect((await watches.createPromptWatch(SESSION, { kind: 'interval', prompt: 'Check the test', everyMinutes: 5 }, start)).id).toBe(first.id);
  await watches.runDuePromptWatches(start + 299_999, deps);
  expect(queued).toHaveLength(0);
  await watches.runDuePromptWatches(start + 300_000, deps);
  expect(queued).toEqual([expect.objectContaining({ text: 'Check the test', sessionId: SESSION,
    scheduled: { scheduleId: first.id, dueAt: start + 300_000, late: false } })]);
  await watches.runDuePromptWatches(start + 600_000, deps);
  expect(queued).toHaveLength(1); // The first message is still waiting in ChatGPT's outbox.
  inputs[0] = { id: queued[0]!.id, state: 'sent', deliveryProof: 'sent' };
  await watches.runDuePromptWatches(start + 600_000, deps);
  expect(queued).toHaveLength(2);
  expect(queued[1]!.id).not.toBe(queued[0]!.id);
});

it('polls GitHub silently, prompts the exact chat once on completed, and survives a restart', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_000_000_000;
  const url = 'https://github.com/example/repo/actions/runs/12345';
  const watch = await watches.createPromptWatch(SESSION, { kind: 'github_run', url, pollMinutes: 2, prompt: 'Review the results' }, start);
  await watches.runDuePromptWatches(start, deps);
  expect(inspectGithub).toHaveBeenCalledTimes(1);
  expect(queued).toHaveLength(0);
  await watches.runDuePromptWatches(start + 60_000, deps);
  expect(inspectGithub).toHaveBeenCalledTimes(1);
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'failure' });
  await watches.runDuePromptWatches(start + 120_000, deps);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({ sessionId: SESSION, text: expect.stringContaining('failure'), scheduled: { scheduleId: watch.id,
    dueAt: start + 120_000, late: false } });
  expect(queued[0]!.text).toContain('Review the results');
  expect(queued[0]).toMatchObject({ mode: 'auto', scheduled: { completionWatch: true } });
  expect((await watches.listPromptWatches(SESSION))[0]).toMatchObject({ active: false, outcome: 'failure' });
  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const restarted = await import('../src/main/prompt-watches.js');
  await restarted.runDuePromptWatches(start + 900_000, deps);
  expect(queued).toHaveLength(1);
});

it('identifies legacy pending and already queued one-shot occurrences, but never intervals', async () => {
  const { watches, deps, queued } = await setup();
  const start = 1_700_000_000_000;
  const signal = await watches.createPromptWatch(SESSION, { kind: 'signal', label: 'legacy', prompt: 'Resume' }, start);
  await watches.createPromptWatch(SESSION, { kind: 'interval', prompt: 'Recurring', everyMinutes: 1 }, start);
  await watches.completePromptWatch(SESSION, signal.id, 'success', start);
  const before = await watches.pendingCompletionOccurrences();
  expect([...before.values()]).toEqual([{ sessionId: SESSION, watchId: signal.id }]);
  await watches.runDuePromptWatches(start + 60_000, deps);
  expect(queued).toHaveLength(2);
  const after = await watches.pendingCompletionOccurrences();
  expect([...after.entries()]).toEqual([...before.entries()]);
});

it('keeps a deterministic event after an uncertain enqueue instead of sending twice', async () => {
  const { watches, deps, inputs, queued } = await setup();
  const start = 1_700_000_000_000;
  const watch = await watches.createPromptWatch(SESSION, { kind: 'interval', prompt: 'Still running?', everyMinutes: 1 }, start);
  const queue = deps.enqueue;
  deps.enqueue = vi.fn(async (input, options) => {
    await queue(input, options);
    throw new Error('Response lost after durable outbox write');
  });
  await watches.runDuePromptWatches(start + 60_000, deps);
  expect(queued).toHaveLength(1);
  expect((await watches.listPromptWatches(SESSION))[0]).toMatchObject({ pendingDueAt: start + 60_000 });
  deps.enqueue = vi.fn(async () => { throw new Error('Must not enqueue twice'); });
  await watches.runDuePromptWatches(start + 90_000, deps);
  expect(deps.enqueue).not.toHaveBeenCalled();
  const recovered = (await watches.listPromptWatches(SESSION))[0]!;
  expect(recovered.pendingDueAt).toBeUndefined();
  expect(recovered).toMatchObject({ lastInputId: inputs[0]!.id, nextDueAt: start + 150_000 });
  expect(queued[0]!.scheduled.scheduleId).toBe(watch.id);
});

it('retries a GitHub read error on its next poll without sending an unverified result', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_000_000_000;
  await watches.createPromptWatch(SESSION, { kind: 'github_run', url: 'https://github.com/example/repo/actions/runs/777',
    pollMinutes: 5, prompt: 'Continue' }, start);
  inspectGithub.mockRejectedValueOnce(new Error('gh not authenticated'));
  await watches.runDuePromptWatches(start, deps);
  expect(queued).toHaveLength(0);
  expect((await watches.listPromptWatches(SESSION))[0]).toMatchObject({ lastError: 'unavailable', nextDueAt: start + 300_000 });
  await watches.runDuePromptWatches(start + 60_000, deps);
  expect(inspectGithub).toHaveBeenCalledTimes(1);
  await watches.runDuePromptWatches(start + 300_000, deps);
  expect(inspectGithub).toHaveBeenCalledTimes(2);
});

it('only cancels a watcher belonging to the same chat, and rejects unsafe GitHub URLs', async () => {
  const { watches, deps, queued } = await setup();
  const first = await watches.createPromptWatch(SESSION, { kind: 'interval', prompt: 'Check', everyMinutes: 1 }, 1_700_000_000_000);
  expect(await watches.cancelPromptWatch(OTHER, first.id)).toBe(false);
  expect((await watches.listPromptWatches(SESSION))).toHaveLength(1);
  expect(await watches.cancelPromptWatch(SESSION, first.id)).toBe(true);
  expect((await watches.listPromptWatches(SESSION))).toHaveLength(0);
  await watches.runDuePromptWatches(1_700_000_100_000, deps);
  expect(queued).toHaveLength(0);
  for (const url of [
    'https://github.com.evil.test/example/repo/actions/runs/123',
    'https://github.com/example/repo/actions/runs/123?token=secret',
    'https://github.com/example/repo/actions/runs/123;echo',
    'http://github.com/example/repo/actions/runs/123',
    'https://github.com/example/repo/actions/runs/not-a-run'
  ]) expect(watches.githubRunTarget(url)).toBeNull();
});

it('completes a local terminal watch only for the exact process incarnation, with no polling prompts', async () => {
  const { watches, deps, queued } = await setup();
  const now = 1_700_100_000_000;
  const first = await watches.createPromptWatch(SESSION, { kind: 'exec_process', prompt: 'Review this test output',
    processId: 1234, incarnation: 77 }, now);
  deps.session = async id => ({ id, conversationId: 'this-conversation', activeTurnId: 'running-turn' });
  deps.inspectExecProcess = () => ({ state: 'running' });
  await watches.runDuePromptWatches(now + 30_000, deps);
  expect(queued).toHaveLength(0);
  expect(await watches.completeExecProcessWatches(1234, 78, 1, now + 31_000)).toBe(0);
  expect(await watches.completeExecProcessWatches(1234, 77, 1, now + 31_000)).toBe(1);
  expect(await watches.completeExecProcessWatches(1234, 77, 1, now + 32_000)).toBe(0);
  await watches.runDuePromptWatches(now + 33_000, deps);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({ scheduled: { scheduleId: first.id, dueAt: now + 31_000, late: false },
    text: expect.stringContaining('exited with code 1') });
  expect(queued[0]!.text).toContain('Review this test output');
  expect(queued[0]).toMatchObject({ mode: 'auto', scheduled: { completionWatch: true } });
  expect((await watches.listPromptWatches(SESSION))[0]).toMatchObject({ active: false, outcome: 'failure', exitCode: 1 });
  await watches.runDuePromptWatches(now + 600_000, deps);
  expect(queued).toHaveLength(1);
});

it('durably accepts one authenticated completion signal, and replays nothing after restart', async () => {
  const { watches, deps, queued } = await setup();
  const now = 1_700_100_000_000;
  const registered = await watches.createPromptWatch(SESSION, { kind: 'signal',
    label: 'independent Python integration', prompt: 'Read the generated report' }, now);
  expect(await watches.completePromptWatch(OTHER, registered.id, 'success', now + 100)).toBe('not_found');
  expect(await watches.completePromptWatch(SESSION, registered.id, 'success', now + 101)).toBe('queued');
  expect(await watches.completePromptWatch(SESSION, registered.id, 'failure', now + 105)).toBe('already_completed');
  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const resumed = await import('../src/main/prompt-watches.js');
  await resumed.runDuePromptWatches(now + 4_000, deps);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({ text: expect.stringContaining('reported success'),
    scheduled: { scheduleId: registered.id, dueAt: now + 101, late: false } });
  await resumed.runDuePromptWatches(now + 20_000, deps);
  expect(queued).toHaveLength(1);
});

it('reports an untracked terminal as unverified rather than falsely claiming success', async () => {
  const { watches, deps, queued } = await setup();
  const now = 1_700_100_000_000;
  await watches.createPromptWatch(SESSION, { kind: 'exec_process', processId: 8800, incarnation: 2,
    prompt: 'Verify whether the local build survived this CoS restart' }, now);
  deps.inspectExecProcess = () => ({ state: 'lost' });
  await watches.runDuePromptWatches(now + 31_000, deps);
  expect(queued).toHaveLength(1);
  expect(queued[0]!.text).toContain('exit unverified');
  expect(queued[0]!.text).not.toContain('exited with code 0');
});


const PROJECT = 'c28c2d7f-dd23-418b-9c43-e2af1d13e84d';
const WATCH_URL = 'https://github.com/example/repo/actions/runs/12345';
const SCOPE = { projectId: PROJECT, accountId: 7, repositoryId: 42, provider: 'cli' as const };

it('holds a saved completion across restart, account switch, and conversation replacement until the same scope is available', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_200_000_000;
  const watch = await watches.createPromptWatch(SESSION, { kind: 'github_run', url: WATCH_URL,
    native: SCOPE, pollMinutes: 1, prompt: 'Review the build' }, start);
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'success' });
  const enqueue = deps.enqueue;
  deps.enqueue = vi.fn(async () => { throw new Error('Crash before durable outbox write'); });
  await watches.runDuePromptWatches(start, deps);
  expect((await watches.listPromptWatches(SESSION))[0]).toMatchObject({ active: true, pendingDueAt: start, outcome: 'success' });
  const first = vi.mocked(deps.enqueue).mock.calls[0]![0];
  expect(first.scheduled.githubWatch).toEqual({ url: WATCH_URL, scope: SCOPE });
  expect(inspectGithub).toHaveBeenCalledWith(WATCH_URL, SESSION, SCOPE);

  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const restarted = await import('../src/main/prompt-watches.js');
  deps.session = async id => ({ id, conversationId: 'replacement-conversation', activeTurnId: null });
  deps.enqueue = enqueue;
  inspectGithub.mockRejectedValue(new Error('Account changed'));
  await restarted.runDuePromptWatches(start + 60_000, deps);
  expect(queued).toHaveLength(0);
  expect((await restarted.listPromptWatches(SESSION))[0]).toMatchObject({
    active: true, pendingDueAt: start, outcome: 'success', lastError: 'unavailable'
  });
  await restarted.runDuePromptWatches(start + 61_000, deps);
  expect(inspectGithub).toHaveBeenCalledTimes(2); // Respect failed-authority backoff.
  // The original completion remains valid even if the workflow is now being rerun.
  inspectGithub.mockResolvedValue({ status: 'in_progress', conclusion: null });
  await restarted.runDuePromptWatches(start + 120_000, deps);
  expect(queued).toHaveLength(1);
  expect(queued[0]).toMatchObject({ id: first.id, sessionId: SESSION, scheduled: { scheduleId: watch.id, dueAt: start },
    text: expect.stringContaining('conclusion: success') });
  await restarted.runDuePromptWatches(start + 900_000, deps);
  expect(queued).toHaveLength(1);
});

it('reconciles a scoped GitHub completion whose enqueue receipt was lost without enqueuing again', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_300_000_000;
  await watches.createPromptWatch(SESSION, { kind: 'github_run', url: WATCH_URL, native: SCOPE,
    pollMinutes: 1, prompt: 'Review the results' }, start);
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'failure' });
  const enqueue = deps.enqueue;
  deps.enqueue = vi.fn(async (input, options) => {
    await enqueue(input, options);
    throw new Error('Lost receipt after durable enqueue');
  });
  await watches.runDuePromptWatches(start, deps);
  expect(queued).toHaveLength(1);
  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const restarted = await import('../src/main/prompt-watches.js');
  deps.enqueue = vi.fn(async () => { throw new Error('Unexpected second enqueue'); });
  inspectGithub.mockRejectedValue(new Error('Account switched after original enqueue'));
  await restarted.runDuePromptWatches(start + 60_000, deps);
  expect(deps.enqueue).not.toHaveBeenCalled();
  expect((await restarted.listPromptWatches(SESSION))[0]).toMatchObject({ active: false, lastInputId: queued[0]!.id });
  expect(queued).toHaveLength(1);
});

it('pins a URL-only project to a verified CLI account and refuses changed project authority', async () => {
  let project: { id: string; githubOnly: true; github: string; githubCli?: { accountId: number; repositoryId: number } } = {
    id: PROJECT, githubOnly: true, github: 'https://github.com/example/repo'
  };
  const status = vi.fn(async () => ({ state: 'ready', account: { accountId: 7, login: 'owner' }, accounts: [] }));
  const verifyRepository = vi.fn(async () => ({ binding: { accountId: 7, repositoryId: 42 } }));
  const inspectRun = vi.fn(async () => ({ status: 'completed', conclusion: 'success' }));
  vi.doMock('../src/main/session/store.js', () => ({ getSession: async () => ({ projectId: project.id }) }));
  vi.doMock('../src/main/projects.js', () => ({ getProject: async () => project }));
  vi.doMock('../src/main/github-cli.js', () => ({ githubCli: { status, verifyRepository, inspectRun } }));
  try {
    const { watches } = await setup();
    const scope = await watches.nativeGitHubWatchScope(SESSION, WATCH_URL);
    expect(scope).toEqual({ ...SCOPE, urlOnly: true });
    expect(verifyRepository).toHaveBeenCalledWith(project.github, 7);
    await watches.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!);
    expect(inspectRun).toHaveBeenCalledWith(project.github, scope, '12345');
    project = { ...project, githubCli: { accountId: 7, repositoryId: 42 } };
    await watches.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!);
    project = { ...project, githubCli: { accountId: 8, repositoryId: 42 } };
    await expect(watches.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!)).rejects.toThrow(/authority changed/);
    await expect(watches.inspectGithubRun(WATCH_URL, SESSION)).rejects.toThrow(/not bound/);
    expect(inspectRun).toHaveBeenCalledTimes(2);
  } finally {
    vi.doUnmock('../src/main/session/store.js');
    vi.doUnmock('../src/main/projects.js');
    vi.doUnmock('../src/main/github-cli.js');
  }
});

it('filters dashboard history by exact project, account and repository, preserving legacy rows in the originating chat', async () => {
  vi.doMock('../src/main/session/store.js', () => ({
    getSession: async (id: string) => ({ projectId: id === SESSION ? PROJECT : 'other-project' })
  }));
  try {
    const { watches } = await setup();
    const start = 1_700_400_000_000;
    for (const [index, scope] of [SCOPE, { ...SCOPE, accountId: 8 }, { ...SCOPE, repositoryId: 43 }, undefined].entries()) {
      await watches.createPromptWatch(SESSION, { kind: 'github_run', url: WATCH_URL.replace('12345', String(12345 + index)),
        native: scope, pollMinutes: 1, prompt: 'Review' }, start);
    }
    await watches.createPromptWatch(OTHER, { kind: 'github_run', url: WATCH_URL, native: SCOPE,
      pollMinutes: 1, prompt: 'Other chat' }, start);
    const visible = await watches.listProjectGitHubWatches(PROJECT, 'https://github.com/example/repo', SCOPE);
    expect(visible).toEqual([expect.objectContaining({ sessionId: SESSION, runId: '12345' })]);
    expect(await watches.listPromptWatches(SESSION)).toHaveLength(4);
  } finally {
    vi.doUnmock('../src/main/session/store.js');
  }
});


it('keeps cancellation responsive during an external GitHub check and coalesces overlapping runner ticks', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_500_000_000;
  const watch = await watches.createPromptWatch(SESSION, { kind: 'github_run', url: WATCH_URL, native: SCOPE,
    pollMinutes: 1, prompt: 'Review' }, start);
  let entered!: () => void;
  const polling = new Promise<void>(resolve => { entered = resolve; });
  let finish!: (value: { status: 'completed'; conclusion: string }) => void;
  const response = new Promise<{ status: 'completed'; conclusion: string }>(resolve => { finish = resolve; });
  inspectGithub.mockImplementationOnce(async () => { entered(); return response; });
  const pass = watches.runDuePromptWatches(start, deps);
  await polling;
  try {
    expect(watches.runDuePromptWatches(start + 30_000, deps)).toBe(pass);
    expect(await watches.cancelPromptWatch(SESSION, watch.id)).toBe(true);
    expect(await watches.listPromptWatches(SESSION)).toHaveLength(0);
  } finally { finish({ status: 'completed', conclusion: 'success' }); }
  await pass;
  expect(inspectGithub).toHaveBeenCalledTimes(1);
  expect(queued).toHaveLength(0);
});


it('deduplicates a completed workflow attempt across a restart and treats a rerun as a new event', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_600_000_000;
  const spec = { kind: 'github_run' as const, url: WATCH_URL, native: SCOPE,
    runAttempt: 1, pollMinutes: 1, prompt: 'Review attempt 1' };
  const first = await watches.createPromptWatch(SESSION, spec, start);
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'failure' });
  await watches.runDuePromptWatches(start, deps);
  expect(inspectGithub).toHaveBeenCalledWith(WATCH_URL, SESSION, SCOPE, 1);
  expect(queued).toHaveLength(1);
  expect(queued[0]!.text).toContain('(attempt 1)');
  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const restarted = await import('../src/main/prompt-watches.js');
  const duplicate = await restarted.createPromptWatch(SESSION, { ...spec, prompt: 'Continue after compaction' }, start + 1000);
  expect(duplicate.id).toBe(first.id);
  expect(duplicate.active).toBe(false);
  const next = await restarted.createPromptWatch(SESSION, { ...spec, runAttempt: 2 }, start + 2000);
  expect(next.id).not.toBe(first.id);
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'success' });
  await restarted.runDuePromptWatches(start + 2000, deps);
  expect(inspectGithub).toHaveBeenLastCalledWith(WATCH_URL, SESSION, SCOPE, 2);
  expect(queued).toHaveLength(2);
  expect(queued[1]!.text).toContain('(attempt 2)');
  expect(queued[1]!.id).not.toBe(queued[0]!.id);
});

it('rejects a mismatched attempt rather than reporting another attempt as the watched completion', async () => {
  const project = { id: PROJECT, githubOnly: true, github: 'https://github.com/example/repo',
    githubCli: { accountId: 7, repositoryId: 42 } };
  const inspectRun = vi.fn(async () => ({ status: 'completed', conclusion: 'success', runAttempt: 2 }));
  vi.doMock('../src/main/session/store.js', () => ({ getSession: async () => ({ projectId: PROJECT }) }));
  vi.doMock('../src/main/projects.js', () => ({ getProject: async () => project }));
  vi.doMock('../src/main/github-cli.js', () => ({ githubCli: { inspectRun } }));
  try {
    const { watches } = await setup();
    await expect(watches.inspectGithubRun(WATCH_URL, SESSION, SCOPE, 1)).rejects.toThrow(/attempt identity changed/);
    await expect(watches.inspectGithubRun(WATCH_URL, SESSION, SCOPE, 2)).resolves.toMatchObject({ runAttempt: 2, status: 'completed' });
    expect(inspectRun).toHaveBeenNthCalledWith(1, project.github, SCOPE, '12345', 1);
    expect(inspectRun).toHaveBeenNthCalledWith(2, project.github, SCOPE, '12345', 2);
  } finally {
    vi.doUnmock('../src/main/session/store.js');
    vi.doUnmock('../src/main/projects.js');
    vi.doUnmock('../src/main/github-cli.js');
  }
});


it('pins the first observed attempt of an older scoped watch and preserves it across restart', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_700_000_000;
  const first = await watches.createPromptWatch(SESSION, { kind: 'github_run', url: WATCH_URL, native: SCOPE,
    pollMinutes: 1, prompt: 'Review attempt' }, start);
  inspectGithub.mockResolvedValue({ status: 'in_progress', conclusion: null, runAttempt: 2 });
  await watches.runDuePromptWatches(start, deps);
  expect(queued).toHaveLength(0);
  expect((await watches.listPromptWatches(SESSION))[0]).toMatchObject({ id: first.id, runAttempt: 2 });
  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const restarted = await import('../src/main/prompt-watches.js');
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'success', runAttempt: 2 });
  await restarted.runDuePromptWatches(start + 60_000, deps);
  expect(inspectGithub).toHaveBeenLastCalledWith(WATCH_URL, SESSION, SCOPE, 2);
  expect(queued[0]?.scheduled.githubWatch).toEqual({ url: WATCH_URL, scope: SCOPE, runAttempt: 2 });
  expect(queued[0]?.text).toContain('(attempt 2)');
});


it('deduplicates an active native watch after CLI connection without replacing its saved credential provider', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_700_900_000_000;
  const native = { projectId: PROJECT, accountId: 7, repositoryId: 42 };
  const spec = { kind: 'github_run' as const, url: WATCH_URL, runAttempt: 1, pollMinutes: 1, prompt: 'Review native run' };
  const original = await watches.createPromptWatch(SESSION, { ...spec, native }, start);
  const duplicate = await watches.createPromptWatch(SESSION, { ...spec, native: SCOPE, prompt: 'Review through CLI' }, start + 1);
  expect(duplicate).toEqual(original);
  expect(await watches.listPromptWatches(SESSION)).toEqual([original]);

  // A stale saved provider must not be silently replaced with CLI credentials.
  inspectGithub.mockRejectedValueOnce(new Error('Legacy native credential unavailable'));
  await watches.runDuePromptWatches(start + 1, deps);
  expect(queued).toHaveLength(0);
  expect(inspectGithub).toHaveBeenCalledWith(WATCH_URL, SESSION, native, 1);
  expect((await watches.listPromptWatches(SESSION))[0]).toMatchObject({
    id: original.id, native, active: true, lastError: 'unavailable'
  });
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'success', runAttempt: 1 });
  await watches.runDuePromptWatches(start + 60_001, deps);
  expect(inspectGithub).toHaveBeenLastCalledWith(WATCH_URL, SESSION, native, 1);
  expect(queued).toHaveLength(1);
});

it('deduplicates a completed CLI watch when a native watch is registered after restart but keeps distinct identities independent', async () => {
  const { watches, deps, queued, inspectGithub } = await setup();
  const start = 1_701_000_000_000;
  const native = { projectId: PROJECT, accountId: 7, repositoryId: 42 };
  const spec = { kind: 'github_run' as const, url: WATCH_URL, runAttempt: 1, pollMinutes: 1, prompt: 'Review CLI run' };
  const first = await watches.createPromptWatch(SESSION, { ...spec, native: SCOPE }, start);
  inspectGithub.mockResolvedValue({ status: 'completed', conclusion: 'success', runAttempt: 1 });
  await watches.runDuePromptWatches(start, deps);
  expect(queued).toHaveLength(1);
  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const restarted = await import('../src/main/prompt-watches.js');
  const duplicate = await restarted.createPromptWatch(SESSION, { ...spec, native, prompt: 'Review native run' }, start + 1);
  expect(duplicate).toMatchObject({ id: first.id, active: false, native: SCOPE });
  await restarted.runDuePromptWatches(start + 2, deps);
  expect(queued).toHaveLength(1);

  const distinct = [
    await restarted.createPromptWatch(SESSION, { ...spec, native, runAttempt: 2 }, start + 3),
    await restarted.createPromptWatch(SESSION, { ...spec, native: { ...native, accountId: 8 } }, start + 3),
    await restarted.createPromptWatch(SESSION, { ...spec, native: { ...native, repositoryId: 43 } }, start + 3),
    await restarted.createPromptWatch(SESSION, { ...spec, native: { ...native, projectId: 'd28c2d7f-dd23-418b-9c43-e2af1d13e84d' } }, start + 3),
    await restarted.createPromptWatch(SESSION, { ...spec, native, url: WATCH_URL.replace('12345', '12346') }, start + 3),
    await restarted.createPromptWatch(OTHER, { ...spec, native }, start + 3)
  ];
  expect(new Set([first.id, ...distinct.map(watch => watch.id)]).size).toBe(7);
  expect(distinct.every(watch => watch.active)).toBe(true);
});

it('does not infer cross-provider attempt identity for older unpinned records', async () => {
  const { watches } = await setup();
  const start = 1_701_100_000_000;
  const native = { projectId: PROJECT, accountId: 7, repositoryId: 42 };
  const spec = { kind: 'github_run' as const, url: WATCH_URL, pollMinutes: 1, prompt: 'Review old run' };
  const original = await watches.createPromptWatch(SESSION, { ...spec, native }, start);
  const other = await watches.createPromptWatch(SESSION, { ...spec, native: SCOPE, runAttempt: 1 }, start);
  expect(other.id).not.toBe(original.id);
  expect(await watches.listPromptWatches(SESSION)).toHaveLength(2);
});


function mockLegacyWatchAuthority() {
  const legacy = { accountId: 7, repositoryId: 42, write: false, actions: false };
  const project: { id: string; githubOnly: true; github: string; githubNative?: typeof legacy; githubCli?: { accountId: number; repositoryId: number } } = {
    id: PROJECT, githubOnly: true, github: 'https://github.com/example/repo', githubNative: legacy
  };
  const nativeStatus = vi.fn(async (): Promise<{ accountId: number; login: string; kind: string } | null> => null);
  const nativeRepository = vi.fn(async () => { throw new Error('Native GitHub credential unavailable'); });
  const cliStatus = vi.fn(async () => ({ state: 'ready', account: { accountId: 7, login: 'owner' }, accounts: [] }));
  const verifyRepository = vi.fn(async () => ({ binding: { accountId: 7, repositoryId: 42 } }));
  const inspectRun = vi.fn(async () => ({ status: 'completed', conclusion: 'success', runAttempt: 1 }));
  const cli = { status: cliStatus, verifyRepository, inspectRun, authorityRevision: 0 };
  vi.doMock('../src/main/session/store.js', () => ({ getSession: async () => ({ projectId: PROJECT }) }));
  vi.doMock('../src/main/projects.js', () => ({ getProject: async () => project }));
  vi.doMock('../src/main/github-native.js', () => ({ nativeGitHubStatus: nativeStatus, nativeGitHubRepository: nativeRepository }));
  vi.doMock('../src/main/github-cli.js', () => ({ githubCli: cli }));
  return { project, legacy, nativeStatus, nativeRepository, cliStatus, verifyRepository, inspectRun, cli };
}

function unmockLegacyWatchAuthority() {
  vi.doUnmock('../src/main/session/store.js');
  vi.doUnmock('../src/main/projects.js');
  vi.doUnmock('../src/main/github-native.js');
  vi.doUnmock('../src/main/github-cli.js');
}

it('registers a legacy CLI fallback only for absent native credentials and exact account and repository', async () => {
  const { project, legacy, nativeStatus, cliStatus, verifyRepository, nativeRepository } = mockLegacyWatchAuthority();
  try {
    const { watches } = await setup();
    const scope = await watches.nativeGitHubWatchScope(SESSION, WATCH_URL);
    expect(scope).toEqual({ ...SCOPE, legacyCliFallback: true });
    expect(verifyRepository).toHaveBeenCalledWith(project.github, 7);
    expect(project.githubNative).toEqual(legacy);
    expect(nativeRepository).not.toHaveBeenCalled();

    cliStatus.mockResolvedValueOnce({ state: 'ready', account: { accountId: 8, login: 'other' }, accounts: [] });
    await expect(watches.nativeGitHubWatchScope(SESSION, WATCH_URL)).rejects.toThrow(/account does not match/);
    expect(verifyRepository).toHaveBeenCalledTimes(1);
    verifyRepository.mockResolvedValueOnce({ binding: { accountId: 7, repositoryId: 43 } });
    await expect(watches.nativeGitHubWatchScope(SESSION, WATCH_URL)).rejects.toThrow(/repository does not match/);
    verifyRepository.mockRejectedValueOnce(new Error('Repository access denied'));
    await expect(watches.nativeGitHubWatchScope(SESSION, WATCH_URL)).rejects.toThrow(/access denied/);

    // A restored native credential during verification invalidates this registration.
    nativeStatus.mockResolvedValueOnce(null).mockResolvedValueOnce({ accountId: 7, login: 'owner', kind: 'app' });
    await expect(watches.nativeGitHubWatchScope(SESSION, WATCH_URL)).rejects.toThrow(/connection changed/);
  } finally { unmockLegacyWatchAuthority(); }
});

it('does not use CLI fallback on native authentication or permission errors or for saved native watches', async () => {
  const { nativeStatus, nativeRepository, cliStatus, inspectRun } = mockLegacyWatchAuthority();
  try {
    const { watches } = await setup();
    const native = { projectId: PROJECT, accountId: 7, repositoryId: 42 };
    nativeStatus.mockRejectedValueOnce(new Error('Saved GitHub connection is invalid'));
    await expect(watches.nativeGitHubWatchScope(SESSION, WATCH_URL)).rejects.toThrow(/invalid/);
    nativeStatus.mockResolvedValueOnce({ accountId: 8, login: 'other', kind: 'app' });
    expect(await watches.nativeGitHubWatchScope(SESSION, WATCH_URL)).toEqual(native);
    nativeRepository.mockRejectedValueOnce(new Error('Native repository permission denied'));
    await expect(watches.inspectGithubRun(WATCH_URL, SESSION, native, 1)).rejects.toThrow(/permission denied/);
    // A new matching registration may select CLI, but an already saved native
    // watch must still fail closed through its original provider.
    const fallback = await watches.nativeGitHubWatchScope(SESSION, WATCH_URL);
    expect(fallback).toEqual({ ...SCOPE, legacyCliFallback: true });
    expect(cliStatus).toHaveBeenCalledTimes(1);
    await expect(watches.inspectGithubRun(WATCH_URL, SESSION, native, 1)).rejects.toThrow(/credential unavailable/);
    expect(inspectRun).not.toHaveBeenCalled();
    const spec = { kind: 'github_run' as const, url: WATCH_URL, runAttempt: 1, pollMinutes: 1, prompt: 'Review' };
    const original = await watches.createPromptWatch(SESSION, { ...spec, native });
    const duplicate = await watches.createPromptWatch(SESSION, { ...spec, native: fallback, prompt: 'Review through CLI' });
    expect(duplicate).toEqual(original);
  } finally { unmockLegacyWatchAuthority(); }
});

it('persists fallback scope through restart and enqueue, rechecks final authority, and respects explicit CLI rebinds', async () => {
  const { project, legacy, nativeStatus, inspectRun, cli } = mockLegacyWatchAuthority();
  try {
    const { watches, deps, queued } = await setup();
    const start = 1_701_200_000_000;
    const scope = await watches.nativeGitHubWatchScope(SESSION, WATCH_URL);
    expect(scope).toEqual({ ...SCOPE, legacyCliFallback: true });
    const spec = { kind: 'github_run' as const, url: WATCH_URL, native: scope, runAttempt: 1, pollMinutes: 1, prompt: 'Review' };
    const original = await watches.createPromptWatch(SESSION, spec, start);
    vi.resetModules();
    (await import('../src/main/durable.js')).initDurableStore(dir);
    const restarted = await import('../src/main/prompt-watches.js');
    expect((await restarted.listPromptWatches(SESSION))[0]).toEqual(original);

    // Restoration does not migrate already registered fallback watches to native.
    nativeStatus.mockResolvedValue({ accountId: 7, login: 'owner', kind: 'app' });
    deps.inspectGithub = restarted.inspectGithubRun;
    await restarted.runDuePromptWatches(start, deps);
    expect(inspectRun).toHaveBeenCalledWith(project.github, scope, '12345', 1);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.scheduled.githubWatch).toEqual({ url: WATCH_URL, scope, runAttempt: 1 });
    const proof = await restarted.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!, 1);
    expect(await proof()).toBe(true);
    project.githubNative = { ...legacy, repositoryId: 43 };
    expect(await proof()).toBe(false);
    await expect(restarted.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!, 1)).rejects.toThrow(/authority changed/);
    project.githubNative = legacy;
    const currentProof = await restarted.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!, 1);
    cli.authorityRevision++;
    expect(await currentProof()).toBe(false);

    project.githubCli = { accountId: 7, repositoryId: 42 };
    const explicit = await restarted.nativeGitHubWatchScope(SESSION, WATCH_URL);
    expect(explicit).toEqual(SCOPE);
    const duplicate = await restarted.createPromptWatch(SESSION, { ...spec, native: explicit }, start + 1);
    expect(duplicate).toMatchObject({ id: original.id, native: scope, active: false });
    const explicitProof = await restarted.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!, 1);
    project.githubCli = { accountId: 8, repositoryId: 42 };
    expect(await explicitProof()).toBe(false);
    await expect(restarted.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!, 1)).rejects.toThrow(/authority changed/);
    const different = await restarted.nativeGitHubWatchScope(SESSION, WATCH_URL);
    expect(different).toMatchObject({ accountId: 8, provider: 'cli' });
    expect(different?.legacyCliFallback).toBeUndefined();
    project.githubCli = undefined;
    project.githubNative = undefined;
    await expect(restarted.assertGitHubWatchAuthority(WATCH_URL, SESSION, scope!, 1)).rejects.toThrow(/authority changed/);
    expect(queued).toHaveLength(1);
  } finally { unmockLegacyWatchAuthority(); }
});


it('coalesces unread worker reports, waits for idle, and fences consumed/cancelled occurrences', async () => {
  const { watches, deps, queued, inputs } = await setup();
  const start = 1_700_000_000_000;
  const familyId = '11111111-1111-4111-8111-111111111111';
  const a = 'a'.repeat(32), b = 'b'.repeat(32), c = 'c'.repeat(32);
  let pending = [a, b], activeTurnId: string | null = 'active';
  deps.session = async id => ({ id, conversationId: 'this-conversation', activeTurnId });
  deps.workerReports = (chat, family) => chat === 'this-conversation' && family === familyId ? pending : null;
  const spec = { kind: 'worker_reports' as const, familyId, prompt: 'Inspect worker reports' };
  const watch = await watches.createPromptWatch(SESSION, spec, start);
  expect((await watches.createPromptWatch(SESSION, spec, start)).id).toBe(watch.id);
  await watches.runDuePromptWatches(start, deps);
  expect(queued).toEqual([]);
  activeTurnId = null;
  await watches.runDuePromptWatches(start + 30_000, deps);
  expect(queued).toHaveLength(1);
  const first = queued[0]!;
  expect(first.scheduled).toMatchObject({ workerReports: true });
  expect(first.scheduled.completionWatch).toBeUndefined();
  expect(first.mode).toBe('auto');
  expect(await watches.workerReportOccurrenceState(SESSION, 'this-conversation', watch.id, first.id, deps.workerReports)).toBe('eligible');
  expect(await watches.workerReportOccurrenceState(OTHER, 'this-conversation', watch.id, first.id, deps.workerReports)).toBe('stale');
  expect(await watches.workerReportOccurrenceState(SESSION, 'other-conversation', watch.id, first.id, deps.workerReports)).toBe('hold');
  inputs[0] = { id: first.id, state: 'sent', deliveryProof: 'sent' };
  await watches.runDuePromptWatches(start + 90_000, deps);
  expect(queued).toHaveLength(1);
  pending = [c];
  expect(await watches.workerReportOccurrenceState(SESSION, 'this-conversation', watch.id, first.id, deps.workerReports)).toBe('stale');
  await watches.runDuePromptWatches(start + 90_001, deps);
  expect(queued).toHaveLength(2);
  const second = queued[1]!;
  expect(second.id).not.toBe(first.id);
  expect((await watches.pendingCompletionOccurrences()).size).toBe(0);
  await watches.cancelPromptWatch(SESSION, watch.id);
  expect(await watches.workerReportOccurrenceState(SESSION, 'this-conversation', watch.id, second.id, deps.workerReports)).toBe('stale');
});

it('recovers the identical worker notification after an uncertain enqueue and restart', async () => {
  const { watches, deps, queued, inputs } = await setup();
  const start = 1_700_000_000_000;
  const familyId = '22222222-2222-4222-8222-222222222222';
  deps.workerReports = () => ['d'.repeat(32)];
  const watch = await watches.createPromptWatch(SESSION, { kind: 'worker_reports', familyId, prompt: 'Worker report' }, start);
  const enqueue = deps.enqueue;
  deps.enqueue = async row => { await enqueue(row); throw new Error('lost response'); };
  await watches.runDuePromptWatches(start, deps);
  expect(queued).toHaveLength(1);
  expect(await watches.workerReportOccurrenceState(SESSION, 'this-conversation', watch.id, queued[0]!.id, deps.workerReports)).toBe('eligible');
  vi.resetModules();
  (await import('../src/main/durable.js')).initDurableStore(dir);
  const restarted = await import('../src/main/prompt-watches.js');
  deps.enqueue = vi.fn(async () => { throw new Error('duplicate enqueue'); });
  await restarted.runDuePromptWatches(start + 60_000, deps);
  expect(deps.enqueue).not.toHaveBeenCalled();
  inputs[0] = { id: queued[0]!.id, state: 'sent', deliveryProof: 'sent' };
  await restarted.runDuePromptWatches(start + 120_000, deps);
  expect(deps.enqueue).not.toHaveBeenCalled();
});
