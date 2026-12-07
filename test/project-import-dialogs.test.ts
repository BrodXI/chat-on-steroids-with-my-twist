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
const settle = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
const choices = [
  { id: 'g-p-' + 'a'.repeat(32), name: 'Research', linkedTo: null },
  { id: 'g-p-' + 'b'.repeat(32), name: 'Design', linkedTo: null },
  { id: 'g-p-' + 'c'.repeat(32), name: 'Already linked', linkedTo: { id: 'local', name: 'Local project' } }
];

async function dialogs() {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const api = {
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
  $<HTMLInputElement>('githubProjectUrl').value = 'git@github.com:Owner/Repo.git';
  $('githubProjectForm').dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
  await settle();
  expect(api.addGitHubProject).toHaveBeenCalledWith('git@github.com:Owner/Repo.git');
  expect(githubAdded).toHaveBeenCalledOnce();
});

it('lists native repositories and links with one explicit repository-wide grant', async () => {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const url = 'https://github.com/Owner/Repo';
  const project = { id: 'cloud', name: 'Repo', path: url, github: url, githubOnly: true, createdAt: 1 };
  const api = {
    githubStatus: vi.fn(() => ok({ accountId: 7, login: 'owner', kind: 'pat' })),
    githubRepositories: vi.fn(() => ok([{ id: 42, name: 'Owner/Repo', url, private: true, defaultBranch: 'main' }])),
    githubLinkProject: vi.fn(() => ok(project)),
    githubDeviceCancel: vi.fn(() => ok(undefined)),
    addGitHubProject: vi.fn(() => ok(project)),
    chatgptProjectChoices: vi.fn(() => ok([])), syncChatgptProjects: vi.fn(() => ok(null))
  };
  const githubAdded = vi.fn();
  const manager = initProjectImportDialogs(api as any, { githubAdded, chatgptSynced: vi.fn() });
  manager.openGithub();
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
  expect(api.addGitHubProject).toHaveBeenCalledWith(url);
  expect(api.githubLinkProject).not.toHaveBeenCalled();
  expect(added).toHaveBeenCalledOnce();
});

it('does not silently save a URL-only project when explicit native connection fails', async () => {
  const { initProjectImportDialogs } = await import('../src/renderer/project-import-dialogs.js');
  const url = 'https://github.com/Owner/Private';
  const api = {
    githubStatus: vi.fn(() => ok({ accountId: 7, login: 'owner', kind: 'app' })),
    githubRepositories: vi.fn(() => ok([])),
    githubLinkProject: vi.fn(() => Promise.resolve({ ok: false, error: 'HTTP 403' })),
    githubDeviceCancel: vi.fn(() => ok(undefined)),
    addGitHubProject: vi.fn(),
    chatgptProjectChoices: vi.fn(() => ok([])), syncChatgptProjects: vi.fn(() => ok(null))
  };
  const added = vi.fn();
  const manager = initProjectImportDialogs(api as any, { githubAdded: added, chatgptSynced: vi.fn() });
  manager.openGithub();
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
  for (const id of ['githubNativeClientId', 'githubNativeToken', 'githubNativeSearch']) {
    const event = new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    $(id).dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  expect(api.addGitHubProject).not.toHaveBeenCalled();
});
