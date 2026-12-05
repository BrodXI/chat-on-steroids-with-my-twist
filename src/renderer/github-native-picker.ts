import type { AppApi } from '../preload/index.js';
import type { GitHubAccountView, GitHubRepoChoice } from '../shared/github-native.js';
import type { LocalProject } from '../shared/projects.js';
import { t } from './i18n.js';

type NativeApi = Pick<AppApi, 'githubStatus' | 'githubDeviceStart' | 'githubDevicePoll' | 'githubDeviceCancel' |
  'githubConnectToken' | 'githubDisconnect' | 'githubRepositories' | 'githubLinkProject'>;
const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

export function initNativeGitHubPicker(api: Partial<NativeApi>, url: HTMLInputElement) {
  const panel = get<HTMLElement>('githubNativePanel');
  const status = get<HTMLElement>('githubNativeStatus');
  const connect = get<HTMLElement>('githubNativeConnect');
  const connected = get<HTMLElement>('githubNativeConnected');
  const client = get<HTMLInputElement>('githubNativeClientId');
  const token = get<HTMLInputElement>('githubNativeToken');
  const code = get<HTMLElement>('githubNativeCode');
  const search = get<HTMLInputElement>('githubNativeSearch');
  const list = get<HTMLElement>('githubNativeRepos');
  const write = get<HTMLInputElement>('githubNativeWrite');
  const actions = get<HTMLInputElement>('githubNativeActions');
  const error = get<HTMLElement>('githubNativeError');
  let account: GitHubAccountView | null = null;
  let repos: GitHubRepoChoice[] = [];
  let epoch = 0, timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false, active = false, linking = false;
  let selected: LocalProject | undefined;
  const supported = Boolean(panel && api.githubStatus && api.githubLinkProject);
  const showError = (message: string | null) => {
    error.hidden = !message;
    error.textContent = message ? t(message) : '';
  };
  const setBusy = (value: boolean) => {
    busy = value;
    for (const control of panel.querySelectorAll<HTMLInputElement | HTMLButtonElement>('input,button'))
      control.disabled = value || linking;
  };
  const paint = () => {
    status.textContent = account ? t('Connected') + ' · @' + account.login : t('Sign in needed');
    connect.hidden = !!account;
    connected.hidden = !account;
    list.replaceChildren();
    if (!account) return;
    const needle = search.value.trim().toLowerCase();
    for (const repo of repos.filter(row => row.name.toLowerCase().includes(needle))) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn chatgpt-sync-choice';
      button.textContent = repo.name + (repo.private ? ' · ' + t('Private repository') : '');
      button.disabled = busy || linking;
      button.addEventListener('click', () => {
        if (busy || linking) return;
        if (url.value.toLowerCase() !== repo.url.toLowerCase()) {
          write.checked = false; actions.checked = false;
        }
        url.value = repo.url;
        url.focus();
      });
      list.append(button);
    }
  };
  const load = async (version: number) => {
    if (!account || !api.githubRepositories) return;
    const reply = await api.githubRepositories();
    if (!active || epoch !== version) return;
    if (reply.ok) repos = reply.data;
    else showError(reply.error);
    paint();
  };
  const setAccount = (value: GitHubAccountView | null) => {
    account = value; repos = [];
    write.checked = !!(value && selected?.githubNative?.accountId === value.accountId && selected.githubNative.write);
    actions.checked = !!(value && selected?.githubNative?.accountId === value.accountId && selected.githubNative.actions);
    paint();
  };
  const stop = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    epoch++;
  };
  const perform = async (operation: (version: number) => Promise<void>) => {
    if (busy || linking || !active) return;
    const version = ++epoch;
    setBusy(true); showError(null);
    try { await operation(version); }
    catch (err) { if (active && epoch === version) showError(err instanceof Error ? err.message : String(err)); }
    finally { if (active && epoch === version) setBusy(false); }
  };
  const poll = (version: number, delay: number) => {
    if (!active || version !== epoch) return;
    timer = setTimeout(async () => {
      if (!active || version !== epoch) return;
      try {
        const result = await api.githubDevicePoll!();
        if (!active || version !== epoch) return;
        if (!result.ok) throw new Error(result.error);
        if (result.data.state === 'pending') { poll(version, result.data.pollAfterMs); return; }
        code.hidden = true; code.textContent = '';
        setAccount(result.data.account);
        await load(version);
      } catch (err) {
        if (active && epoch === version) {
          code.hidden = true; code.textContent = '';
          showError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (active && epoch === version && code.hidden) setBusy(false);
      }
    }, Math.max(1000, delay));
  };
  if (supported) {
    panel.hidden = false;
    search.addEventListener('input', paint);
    url.addEventListener('input', () => { write.checked = false; actions.checked = false; });
    get<HTMLButtonElement>('githubNativeSignIn').addEventListener('click', () => {
      void perform(async version => {
        const result = await api.githubDeviceStart!(client.value.trim());
        if (!active || version !== epoch) return;
        if (!result.ok) throw new Error(result.error);
        code.textContent = result.data.userCode;
        code.hidden = false;
        poll(version, result.data.pollAfterMs);
      }).then(() => { if (active && !code.hidden) setBusy(true); });
    });
    get<HTMLButtonElement>('githubNativeTokenConnect').addEventListener('click', () => {
      const value = token.value.trim(); token.value = '';
      void perform(async version => {
        const result = await api.githubConnectToken!(value);
        if (!active || version !== epoch) return;
        if (!result.ok) throw new Error(result.error);
        setAccount(result.data);
        await load(version);
      });
    });
    get<HTMLButtonElement>('githubNativeDisconnect').addEventListener('click', () => {
      void perform(async version => {
        const result = await api.githubDisconnect!();
        if (!active || version !== epoch) return;
        if (!result.ok) throw new Error(result.error);
        setAccount(null);
      });
    });
  }
  return {
    get busy() { return busy; },
    get account() { return account; },
    open(project?: LocalProject) {
      if (!supported) return;
      stop(); active = true; selected = project; linking = false;
      code.hidden = true; code.textContent = ''; token.value = ''; search.value = '';
      setAccount(null); setBusy(false);
      void perform(async version => {
        const result = await api.githubStatus!();
        if (!active || version !== epoch) return;
        if (!result.ok) throw new Error(result.error);
        setAccount(result.data);
        await load(version);
      });
    },
    close() {
      if (!supported) return;
      active = false; stop(); account = null; repos = []; busy = false; linking = false;
      code.hidden = true; code.textContent = ''; token.value = '';
      void api.githubDeviceCancel?.().catch(() => undefined);
    },
    setLinking(value: boolean) { if (supported) { linking = value; setBusy(busy); } },
    link(value: string) {
      return account && api.githubLinkProject ? api.githubLinkProject(value, account.accountId, write.checked, actions.checked) : null;
    }
  };
}
