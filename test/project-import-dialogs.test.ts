import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let dom: JSDOM;
beforeEach(() => {
  vi.resetModules();
  dom = new JSDOM(readFileSync('src/renderer/index.html', 'utf8'), { url: 'https://local.test/' });
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, Event: dom.window.Event });
});
afterEach(() => dom.window.close());

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
const ok = <T>(data: T) => Promise.resolve({ ok: true as const, data });
const settle = async () => { for (let i = 0; i < 24; i++) await Promise.resolve(); };
const ready = { state: 'ready', account: { accountId: 7, login: 'owner' }, accounts: [{ login: 'owner', active: true }] } as const;
const cliApi = () => ({
  githubCliStatus: vi.fn(() => ok(ready)),
  githubCliRepositories: vi.fn(() => ok({ repositories: [], hasMore: false })),
  githubCliLoginStart: vi.fn(() => ok({ state: 'failed' })),
  githubCliLoginPoll: vi.fn(() => ok({ state: 'failed' })),
  githubCliLoginCancel: vi.fn(() => ok(undefined)),
  githubCliLoginBrowser: vi.fn(() => ok(undefined))
});
const choices = [
  { id: 'g-p-' + 'a'.repeat(32), name: 'Research', linkedTo: null },
  { id: 'g-p-' + 'b'.repeat(32), name: 'Design', linkedTo: null },
  { id: 'g-p-' + 'c'.repeat(32), name: 'Already linked', linkedTo: { id: 'local', name: 'Local project' } }
];

async function dialogs() {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const api = {
    ...cliApi(),
    chatgptProjectChoices: vi.fn(() => ok(choices)),
    syncChatgptProjects: vi.fn(() => ok({ created: [], updated: [], skipped: 3 })),
    addGitHubProject: vi.fn(() => ok({ id: 'cloud', name: 'Repo', path: 'https://github.com/Owner/Repo', githubOnly: true, createdAt: 1 }))
  };
  const githubAdded = vi.fn(), chatgptSynced = vi.fn();
  const manager = initProjectImportDialogs(api as any, { githubAdded, chatgptSynced });
  return { api, manager, githubAdded, chatgptSynced };
}

it('shows the current workspace Projects and selectively syncs only checked ids', async () => {
  const { api, manager, chatgptSynced } = await dialogs();
  await manager.openChatgpt();
  const boxes = [...document.querySelectorAll<HTMLInputElement>('#chatgptSyncList input[type=checkbox]')];
  expect(boxes).toHaveLength(3);
  expect(boxes.map(box => box.checked)).toEqual([true, true, false]);
  boxes[1]!.click();
  $('chatgptSyncSelected').click();
  await settle();
  expect(api.syncChatgptProjects).toHaveBeenCalledWith([choices[0]!.id]);
  expect(chatgptSynced).toHaveBeenCalledOnce();
});

it('Sync all includes every listed project even when selected checkboxes differ', async () => {
  const { api, manager } = await dialogs();
  await manager.openChatgpt();
  $<HTMLInputElement>('chatgptSyncSearch').value = 'Design';
  $<HTMLInputElement>('chatgptSyncSearch').dispatchEvent(new dom.window.Event('input'));
  expect(document.querySelectorAll('#chatgptSyncList input[type=checkbox]')).toHaveLength(1);
  $('chatgptSyncAll').click();
  await settle();
  expect(api.syncChatgptProjects).toHaveBeenCalledWith(undefined);
});

it('creates a cloud GitHub project from its URL without choosing a folder', async () => {
  const { api, manager, githubAdded } = await dialogs();
  manager.openGithub();
  expect(api.addGitHubProject).not.toHaveBeenCalled();
  expect($('githubProjectSubmit').textContent).toMatch(/cloud project/i);
  await settle();
  $<HTMLInputElement>('githubProjectUrl').value = 'git@github.com:Owner/Repo.git';
  $('githubProjectForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  expect(api.addGitHubProject).toHaveBeenCalledWith('git@github.com:Owner/Repo.git', 7);
  expect(githubAdded).toHaveBeenCalledOnce();
});

it('lists native repositories and links with one explicit repository-wide grant', async () => {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const url = 'https://github.com/Owner/Repo';
  const project = { id: 'cloud', name: 'Repo', path: url, github: url, githubOnly: true, createdAt: 1 };
  const api = {
    ...cliApi(),
    githubStatus: vi.fn(() => ok({ accountId: 7, login: 'owner', kind: 'pat' })),
    githubRepositories: vi.fn(() => ok([{ id: 42, name: 'Owner/Repo', url, private: true, defaultBranch: 'main' }])),
    githubLinkProject: vi.fn(() => ok(project)),
    githubDeviceCancel: vi.fn(() => ok(undefined)),
    addGitHubProject: vi.fn(() => ok(project)),
    chatgptProjectChoices: vi.fn(() => ok([])), syncChatgptProjects: vi.fn(() => ok(null))
  };
  const githubAdded = vi.fn();
  const manager = initProjectImportDialogs(api as any, { githubAdded, chatgptSynced: vi.fn() });
  manager.openGithub({ ...project, githubOnly: true, githubNative: { accountId: 7, repositoryId: 42, write: true, actions: true } });
  await settle();
  expect($('githubNativeStatus').textContent).toContain('@owner');
  document.querySelector<HTMLButtonElement>('#githubNativeRepos button')!.click();
  expect($<HTMLInputElement>('githubProjectUrl').value).toBe(url);
  expect(document.querySelector('#githubNativeConnected input[type=checkbox]')).toBeNull();
  expect($('githubNativeConnected').textContent).toContain('all supported GitHub operations');
  expect(api.githubLinkProject).not.toHaveBeenCalled();
  $('githubNativeLinkSubmit').click();
  await settle();
  expect(api.githubLinkProject).toHaveBeenCalledWith(url, 7);
  expect(api.addGitHubProject).not.toHaveBeenCalled();
  expect(githubAdded).toHaveBeenCalledOnce();
});

it('defaults to the ChatGPT connector even when a native account is connected', async () => {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const url = 'https://github.com/Owner/Private';
  const project = { id: 'cloud', name: 'Private', path: url, github: url, githubOnly: true, createdAt: 1 };
  const api = {
    ...cliApi(),
    githubStatus: vi.fn(() => ok({ accountId: 7, login: 'owner', kind: 'app' })),
    githubRepositories: vi.fn(() => ok([])),
    githubLinkProject: vi.fn(() => Promise.resolve({ ok: false, error: 'HTTP 403' })),
    githubDeviceCancel: vi.fn(() => ok(undefined)),
    addGitHubProject: vi.fn(() => ok(project)),
    chatgptProjectChoices: vi.fn(() => ok([])), syncChatgptProjects: vi.fn(() => ok(null))
  };
  const added = vi.fn();
  const manager = initProjectImportDialogs(api as any, { githubAdded: added, chatgptSynced: vi.fn() });
  manager.openGithub();
  await settle();
  expect($<HTMLDetailsElement>('githubNativePanel').open).toBe(false);
  $<HTMLInputElement>('githubProjectUrl').value = url;
  $('githubProjectForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  expect(api.addGitHubProject).toHaveBeenCalledWith(url, 7);
  expect(api.githubLinkProject).not.toHaveBeenCalled();
  expect(added).toHaveBeenCalledOnce();
});

it('does not silently save a URL-only project when explicit native connection fails', async () => {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const url = 'https://github.com/Owner/Private';
  const api = {
    ...cliApi(),
    githubStatus: vi.fn(() => ok({ accountId: 7, login: 'owner', kind: 'app' })),
    githubRepositories: vi.fn(() => ok([])),
    githubLinkProject: vi.fn(() => Promise.resolve({ ok: false, error: 'HTTP 403' })),
    githubDeviceCancel: vi.fn(() => ok(undefined)),
    addGitHubProject: vi.fn(),
    chatgptProjectChoices: vi.fn(() => ok([])), syncChatgptProjects: vi.fn(() => ok(null))
  };
  const added = vi.fn();
  const manager = initProjectImportDialogs(api as any, { githubAdded: added, chatgptSynced: vi.fn() });
  manager.openGithub({ id: 'cloud', name: 'Private', path: url, github: url, githubOnly: true, createdAt: 1, githubNative: { accountId: 7, repositoryId: 42, write: true, actions: true } });
  await settle();
  $<HTMLInputElement>('githubProjectUrl').value = url;
  $('githubNativeLinkSubmit').click();
  await settle();
  expect(api.githubLinkProject).toHaveBeenCalledWith(url, 7);
  expect(api.addGitHubProject).not.toHaveBeenCalled();
  expect($('githubProjectError').textContent).toBe('HTTP 403');
  expect(added).not.toHaveBeenCalled();
});

it('does not implicitly submit a cloud project when Enter is pressed in native account fields', async () => {
  const { api, manager } = await dialogs();
  manager.openGithub();
  $<HTMLInputElement>('githubProjectUrl').value = 'https://github.com/Owner/Repo';
  for (const id of ['githubNativeClientId', 'githubNativeToken', 'githubNativeSearch', 'githubCliSearch']) {
    const event = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    $(id).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(api.addGitHubProject).not.toHaveBeenCalled();
});

it('requires CLI authentication before creating a new project, even through direct form submit', async () => {
  const { api, manager, githubAdded } = await dialogs();
  api.githubCliStatus.mockResolvedValueOnce({ ok: true, data: { state: 'signed-out', accounts: [] } } as any);
  manager.openGithub(); await settle();
  expect($<HTMLButtonElement>('githubProjectSubmit').disabled).toBe(true);
  expect($('githubNativePanel').hidden).toBe(true);
  expect($('githubCliSignIn').hidden).toBe(false);
  $<HTMLInputElement>('githubProjectUrl').value = 'https://github.com/Owner/Repo';
  $('githubProjectForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  expect(api.addGitHubProject).not.toHaveBeenCalled();
  expect(githubAdded).not.toHaveBeenCalled();
});

it('shows private CLI repositories and selects the exact repository before creation', async () => {
  const { api, manager } = await dialogs();
  const url = 'https://github.com/Owner/Private';
  api.githubCliRepositories.mockResolvedValueOnce({ ok: true, data: { repositories: [{ id: 42, name: 'Owner/Private', url, private: true, defaultBranch: 'main' }], hasMore: true } } as any);
  manager.openGithub(); await settle();
  expect($('githubCliStatus').textContent).toContain('@owner');
  expect($('githubCliRepos').textContent).toContain('Owner/Private');
  expect($('githubCliMore').hidden).toBe(false);
  document.querySelector<HTMLButtonElement>('#githubCliRepos button')!.click();
  $('githubProjectForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  expect(api.addGitHubProject).toHaveBeenCalledWith(url, 7, 42);
});

it('preserves manually entered repository URLs when the first account check finishes', async () => {
  const { manager, api } = await dialogs();
  manager.openGithub();
  const url = $<HTMLInputElement>('githubProjectUrl');
  url.value = 'https://github.com/Owner/Manual';
  url.dispatchEvent(new dom.window.Event('input'));
  await settle();
  expect(url.value).toBe('https://github.com/Owner/Manual');
  $('githubProjectForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  expect(api.addGitHubProject).toHaveBeenCalledWith(url.value, 7);
});

it('shows a dashboard only for an existing GitHub project and loads it explicitly', async () => {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const url = 'https://github.com/Owner/Private';
  const api = {
    ...cliApi(),
    addGitHubProject: vi.fn(), chatgptProjectChoices: vi.fn(() => ok([])), syncChatgptProjects: vi.fn(() => ok(null)),
    githubCliDashboard: vi.fn(() => ok({ repository: { id: 42, name: 'Owner/Private', url, private: true, defaultBranch: 'main' }, checkedAt: 1, sections: [{ section: 'runs', unavailable: false, rows: [{ label: 'CI', detail: 'success', ref: '1234' }] }] })),
    githubCliDashboardOpen: vi.fn(() => ok(undefined))
  };
  const manager = initProjectImportDialogs(api as any, { githubAdded: vi.fn(), chatgptSynced: vi.fn() });
  manager.openGithub(); await settle();
  expect($('githubDashboard').hidden).toBe(true);
  $('githubProjectCancel').click();
  manager.openGithub({ id: 'cloud', name: 'Private', path: url, github: url, githubOnly: true, createdAt: 1 });
  await settle();
  expect($('githubDashboard').hidden).toBe(false);
  expect(api.githubCliDashboard).not.toHaveBeenCalled();
  $('githubDashboardRefresh').click(); await settle();
  expect(api.githubCliDashboard).toHaveBeenCalledWith('cloud', 7);
  expect($('githubDashboardContent').textContent).toContain('CI');
  document.querySelector<HTMLButtonElement>('#githubDashboardContent button')!.click();
  await settle();
  expect(api.githubCliDashboardOpen).toHaveBeenCalledWith('cloud', 'runs', '1234');
});

it('opens the official browser once when the CLI returns a device code and enables project creation after verification', async () => {
  vi.useFakeTimers();
  try {
    const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
    const api = {
      ...cliApi(), githubCliStatus: vi.fn(() => ok({ state: 'signed-out', accounts: [] })),
      githubCliLoginStart: vi.fn(() => ok({ state: 'pending', attemptId: 'test', userCode: 'ABCD-EFGH' })),
      githubCliLoginPoll: vi.fn().mockResolvedValueOnce({ ok: true, data: { state: 'pending', attemptId: 'test', userCode: 'ABCD-EFGH' } }).mockResolvedValueOnce({ ok: true, data: { state: 'finished', status: ready } }),
      githubCliLoginBrowser: vi.fn(() => ok(undefined)), githubCliLoginCancel: vi.fn(() => ok(undefined)),
      addGitHubProject: vi.fn(), chatgptProjectChoices: vi.fn(() => ok([])), syncChatgptProjects: vi.fn(() => ok(null))
    };
    const manager = initProjectImportDialogs(api as any, { githubAdded: vi.fn(), chatgptSynced: vi.fn() });
    manager.openGithub(); await settle();
    $('githubCliSignIn').click(); await settle();
    expect(api.githubCliLoginBrowser).toHaveBeenCalledOnce();
    expect($('githubCliCode').textContent).toBe('ABCD-EFGH');
    await vi.advanceTimersByTimeAsync(2000); await settle();
    expect(api.githubCliLoginBrowser).toHaveBeenCalledOnce();
    expect($<HTMLButtonElement>('githubProjectSubmit').disabled).toBe(false);
    expect($('githubCliCode').textContent).toBe('');
    $('githubProjectCancel').click();
  } finally { vi.useRealTimers(); }
});
