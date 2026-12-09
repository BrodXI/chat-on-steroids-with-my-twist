import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dom: JSDOM;
beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM('<details id="githubDashboard"><button id="githubDashboardRefresh"></button><button id="githubDashboardBrowser"></button><p id="githubDashboardStatus"></p><div id="githubDashboardContent"></div></details>', { url: 'https://local.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Event: dom.window.Event });
});
afterEach(() => dom.window.close());
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const ok = <T>(data: T) => ({ ok: true as const, data });
const project = { id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee3', name: 'Repo', path: 'https://github.com/Owner/Repo', github: 'https://github.com/Owner/Repo', githubOnly: true as const, createdAt: 3, githubCli: { accountId: 7, repositoryId: 42 } };
const data = {
  repository: { id: 42, name: 'Owner/Repo', url: project.github, private: true, defaultBranch: 'main' },
  checkedAt: 123, watches: [],
  sections: [
    { section: 'branches', unavailable: false, rows: [{ label: 'topic', detail: 'abc', ref: 'topic' }] },
    { section: 'workflows', unavailable: false, rows: [{ label: 'Build', detail: 'active', ref: '99', state: 'active' }] },
    { section: 'runs', unavailable: false, rows: [
      { label: 'Failed', detail: 'failure', ref: '1234', status: 'completed', conclusion: 'failure', runAttempt: 2 },
      { label: 'Running', detail: 'running', ref: '1235', status: 'in_progress', conclusion: null, runAttempt: 1 },
      { label: 'Success', detail: 'success', ref: '1236', status: 'completed', conclusion: 'success', runAttempt: 1 }
    ] }
  ]
};
const buttons = (name: string) => [...document.querySelectorAll<HTMLButtonElement>('#githubDashboardContent button')].filter(b => b.textContent === name);
const refresh = () => document.getElementById('githubDashboardRefresh') as HTMLButtonElement;
const status = () => document.getElementById('githubDashboardStatus')!.textContent;
async function setup() {
  let account = 7;
  const api = {
    githubCliDashboard: vi.fn(async () => ok(data)),
    githubCliWorkflowAction: vi.fn(async () => ok({ state: 'accepted' })),
    githubCliRunArtifacts: vi.fn(async () => ok({ artifacts: [{ id: 1, name: '<img src=x>', sizeBytes: 100, expired: false, expiresAt: null }], more: true })),
    githubCliSetContext: vi.fn(async () => ok({ ...project, githubContext: { ...project.githubCli, kind: 'branch', ref: 'topic', headSha: 'a'.repeat(40), branch: 'topic', verifiedAt: 1 } })),
    githubCliClearContext: vi.fn(async () => ok(project))
  };
  const { initGitHubDashboard } = await import('../src/renderer/github-dashboard.js');
  const dashboard = initGitHubDashboard(api as any, () => account);
  dashboard.show(project); refresh().click(); await settle();
  return { api, dashboard, switchAccount: (id: number) => { account = id; dashboard.update(); } };
}

it('shows only eligible workflow actions, sends the selected branch and requires a fresh read after acceptance', async () => {
  const { api } = await setup();
  expect(buttons('Retry failed jobs')).toHaveLength(1);
  expect(buttons('Cancel run')).toHaveLength(1);
  expect(buttons('Run workflow')).toHaveLength(1);
  const select = document.querySelector<HTMLSelectElement>('#githubDashboardContent select')!;
  select.value = 'topic';
  const action = buttons('Run workflow')[0]!;
  action.click(); action.click();
  await settle();
  expect(api.githubCliWorkflowAction).toHaveBeenCalledExactlyOnceWith(project.id, 7, { kind: 'dispatch', workflowId: '99', branch: 'topic' });
  expect(buttons('Run workflow')).toHaveLength(0);
  expect(status()).toContain('Workflow request accepted'); // confirmation status is displayed, not fabricated run completion
  expect(refresh().disabled).toBe(false);
});

it('does not keep action controls or delayed results after switching accounts', async () => {
  const { api, switchAccount } = await setup();
  let resolve!: (result: any) => void;
  api.githubCliWorkflowAction.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
  buttons('Retry failed jobs')[0]!.click();
  switchAccount(8);
  resolve(ok({ state: 'accepted' })); await settle();
  expect(status()).toContain('Reconnect');
  expect(buttons('Retry failed jobs')).toHaveLength(0);
  expect(refresh().disabled).toBe(true);
});

it('renders bounded artifact metadata as text and persists only explicitly selected development context', async () => {
  const { api } = await setup();
  expect(api.githubCliSetContext).not.toHaveBeenCalled();
  buttons('Artifacts')[0]!.click(); await settle();
  expect(api.githubCliRunArtifacts).toHaveBeenCalledExactlyOnceWith(project.id, 7, '1234');
  expect(document.getElementById('githubDashboardContent')!.textContent).toContain('<img src=x>');
  expect(document.querySelector('#githubDashboardContent img')).toBeNull();
  buttons('Use as development context')[0]!.click(); await settle();
  expect(api.githubCliSetContext).toHaveBeenCalledExactlyOnceWith(project.id, 7, 'branch', 'topic');
  expect(buttons('Clear development context')).toHaveLength(1);
  buttons('Clear development context')[0]!.click(); await settle();
  expect(api.githubCliClearContext).toHaveBeenCalledExactlyOnceWith(project.id, 7);
  expect(buttons('Clear development context')).toHaveLength(0);
});


it('explains CLI reconnection and hides legacy account data after a switch', async () => {
  const { api, dashboard, switchAccount } = await setup();
  const { githubCli: _, ...legacy } = project;
  dashboard.show({ ...legacy, githubNative: { accountId: 7, repositoryId: 42, write: true, actions: true } });
  api.githubCliDashboard.mockClear();
  refresh().click(); await settle();
  expect(api.githubCliDashboard).toHaveBeenCalledExactlyOnceWith(project.id, 7);
  expect(document.getElementById('githubDashboardContent')!.textContent).toContain('Connect this project to GitHub CLI to enable workflow controls and development context.');
  expect(buttons('Run workflow')).toHaveLength(0);
  expect(buttons('Use as development context')).toHaveLength(0);
  switchAccount(8);
  expect(refresh().disabled).toBe(true);
  expect(document.getElementById('githubDashboardContent')!.textContent).toBe('');
  expect(status()).toContain('Reconnect');
  refresh().click(); await settle();
  expect(api.githubCliDashboard).toHaveBeenCalledTimes(1);
  dashboard.show({ ...project, githubCli: { accountId: 8, repositoryId: 42 } });
  refresh().click(); await settle();
  expect(buttons('Run workflow')).toHaveLength(1);
});
