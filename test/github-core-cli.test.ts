import { beforeEach, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  caller: { sessionId: 'session', conversationId: 'conversation' } as { sessionId?: string; conversationId?: string },
  attachment: 'current', readOnly: false,
  project: {} as any,
  status: vi.fn(),
  native: vi.fn(),
  coreRead: vi.fn(),
  workflowAction: vi.fn(),
  inspectRun: vi.fn()
}));
vi.mock('../src/main/config.js', () => ({ getConfig: () => ({ readOnly: f.readOnly }) }));
vi.mock('../src/main/projects.js', () => ({ getProject: async () => f.project }));
vi.mock('../src/main/session/store.js', () => ({ getSession: async () => ({ projectId: 'project' }), conversationAttachment: async () => f.attachment }));
vi.mock('../src/main/mcp/call-context.js', () => ({ currentCaller: () => f.caller }));
vi.mock('../src/main/github-native.js', () => ({ nativeGitHubRepository: f.native, nativeGitHubStatus: f.status }));
vi.mock('../src/main/github-cli.js', () => ({ githubCli: { coreReadRepository: f.coreRead, workflowAction: f.workflowAction, inspectRun: f.inspectRun } }));
vi.mock('../src/main/mcp/kernel.js', () => ({
  guard: async (_name: string, fn: () => Promise<any>) => {
    try { return await fn(); } catch (err) { return { isError: true, content: [{ text: String(err) }] }; }
  },
  ok: (text: string) => ({ content: [{ text }] }),
  fail: (text: string) => ({ isError: true, content: [{ text }] }),
  failIdentity: (text: string) => ({ isError: true, content: [{ text }] })
}));
const { githubScope, githubReadRepository, recheckGitHubScope } = await import('../src/main/mcp/github-scope.js');
const { registerNativeGitHubRead } = await import('../src/main/mcp/github-read-tool.js');
const { registerNativeGitHubWrite } = await import('../src/main/mcp/github-write-tool.js');
const url = 'https://github.com/Owner/Repo';
const binding = { accountId: 7, repositoryId: 42 };
const legacy = { ...binding, write: true, actions: true };
beforeEach(() => {
  vi.resetAllMocks();
  f.caller = { sessionId: 'session', conversationId: 'conversation' };
  f.attachment = 'current'; f.readOnly = false;
  f.project = { id: 'project', githubOnly: true, github: url, githubCli: binding };
  f.status.mockResolvedValue(null);
  f.coreRead.mockResolvedValue({ info: { id: 42, private: true }, get: vi.fn() });
  f.workflowAction.mockResolvedValue({ state: 'accepted' });
  f.inspectRun.mockResolvedValue({ status: 'completed', conclusion: 'failure', runAttempt: 3 });
});

function tool(register: (reg: any) => void, readOnly = false) {
  let handler!: (input: any) => Promise<any>;
  let schema: any;
  register({ sessionToolsLive: true, ctx: { readOnly }, register: (_name: string, declaration: any, call: typeof handler) => {
    schema = declaration.inputSchema; handler = call;
  } });
  return (input: any) => handler(schema.parse(input));
}

it('uses explicit CLI identity for Core reads without native credentials, including when an obsolete legacy account exists', async () => {
  f.project.githubNative = { ...legacy, accountId: 8 };
  const read = tool(registerNativeGitHubRead);
  const result = await read({ action: 'info' });
  expect(JSON.parse(result.content[0].text)).toEqual({ id: 42, private: true });
  expect(f.coreRead).toHaveBeenCalledWith(url, binding, expect.any(Function));
  expect(f.native).not.toHaveBeenCalled();
  expect(f.status).not.toHaveBeenCalled();
});

it('preserves native legacy behavior and only permits missing-credential legacy reads through the same pinned identity', async () => {
  delete f.project.githubCli;
  f.project.githubNative = legacy;
  const selected = await githubScope(true, false);
  expect(selected).toMatchObject({ provider: 'cli', legacyReadOnly: true, binding });
  await githubReadRepository(true, false, selected!);
  expect(f.coreRead).toHaveBeenCalledWith(url, binding, expect.any(Function));
  await expect(githubScope(true, false, 'actions')).rejects.toThrow(/Reconnect/);
  f.status.mockResolvedValue({ accountId: 7, login: 'owner' });
  expect(await githubScope(true, false, 'actions')).toMatchObject({ provider: 'native', binding: legacy });
  f.status.mockRejectedValue(new Error('Saved GitHub connection is invalid'));
  await expect(githubScope(true, false)).rejects.toThrow(/invalid/);
});

it('preserves matching legacy restrictions, read-only and exact current chat proof', async () => {
  f.project.githubNative = { ...legacy, actions: false };
  const write = tool(registerNativeGitHubWrite);
  expect((await write({ action: 'cancel_run', id: 123 })).isError).toBe(true);
  expect(f.workflowAction).not.toHaveBeenCalled();
  f.project.githubNative = legacy;
  f.readOnly = true;
  expect((await write({ action: 'cancel_run', id: 123 })).isError).toBe(true);
  f.readOnly = false; f.attachment = 'previous';
  expect(await githubScope(true, false)).toBeNull();
  f.attachment = 'current'; f.caller = {};
  expect(await githubScope(true, false)).toBeNull();
  expect(f.coreRead).not.toHaveBeenCalled();
});

it('routes only supported Core CLI workflow operations, pins attempt and rechecks live scope', async () => {
  const write = tool(registerNativeGitHubWrite);
  const rejected = await write({ action: 'branch', branch: 'cos/test', commit: 'a'.repeat(40) });
  expect(rejected.isError).toBe(true);
  expect(rejected.content[0].text).toContain('connected GitHub tool');
  const inputs = await write({ action: 'dispatch', workflowId: 99, ref: 'main', inputs: { x: 'y' } });
  expect(inputs.isError).toBe(true);
  expect(f.workflowAction).not.toHaveBeenCalled();
  expect((await write({ action: 'retry_failed', id: 123 })).isError).toBeUndefined();
  expect(f.workflowAction).toHaveBeenCalledWith(url, binding, { kind: 'retry_failed', runId: '123', runAttempt: 3 }, expect.any(Function));
  const revalidate = f.workflowAction.mock.calls[0]![3] as () => Promise<void>;
  f.project.githubCli = { ...binding, accountId: 8 };
  await expect(revalidate()).rejects.toThrow(/repository or chat changed/);
  expect(f.native).not.toHaveBeenCalled();
});

it('retains matching native content writes and refuses stale provider or absent binding', async () => {
  f.project.githubNative = legacy;
  f.status.mockResolvedValue({ accountId: 7, login: 'owner' });
  expect(await githubScope(true, false, 'write')).toMatchObject({ provider: 'native', binding: legacy });
  const selected = await githubScope(true, false);
  delete f.project.githubCli;
  await expect(recheckGitHubScope(true, false, 'read', selected!)).rejects.toThrow(/repository or chat changed/);
  delete f.project.githubNative;
  await expect(githubScope(true, false)).rejects.toThrow(/no verified CoS GitHub binding/);
});
