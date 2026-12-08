import type { AppApi } from '../preload/index.js';
import type { GitHubCliAccount, GitHubCliLogin, GitHubCliStatus } from '../shared/github-cli.js';
import type { GitHubRepoChoice } from '../shared/github-native.js';
import { t } from './i18n.js';

type CliApi = Pick<AppApi, 'githubCliStatus' | 'githubCliInstallHelp' | 'githubCliLoginStart' | 'githubCliLoginPoll' |
  'githubCliLoginCancel' | 'githubCliLoginBrowser' | 'githubCliSwitch' | 'githubCliLogout' | 'githubCliRepositories'>;
const get = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function initGitHubCliPicker(api: Partial<CliApi>, url: HTMLInputElement, changed: () => void) {
  const panel = get('githubCliPanel'), status = get('githubCliStatus'), error = get('githubCliError');
  const install = get<HTMLButtonElement>('githubCliInstall'), signIn = get<HTMLButtonElement>('githubCliSignIn');
  const refresh = get<HTMLButtonElement>('githubCliRefresh'), disconnect = get<HTMLButtonElement>('githubCliLogout');
  const accounts = get<HTMLSelectElement>('githubCliAccounts'), switchButton = get<HTMLButtonElement>('githubCliSwitch');
  const login = get('githubCliLogin'), code = get('githubCliCode'), cancel = get<HTMLButtonElement>('githubCliCancelLogin');
  const browser = get<HTMLButtonElement>('githubCliBrowser'), connected = get('githubCliConnected');
  const search = get<HTMLInputElement>('githubCliSearch'), list = get('githubCliRepos'), more = get<HTMLButtonElement>('githubCliMore');
  let state: GitHubCliStatus | null = null, repos: GitHubRepoChoice[] = [], page = 0, hasMore = false;
  let active = false, busy = false, linking = false, epoch = 0, attemptId: string | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fixedUrl: string | undefined;
  let selectedRepo: { id: number; url: string; accountId: number } | undefined;
  let lastAccountId: number | undefined;
  let loginPollErrors = 0, loginDeadline = 0, openedDevice = false;
  const account = () => state?.state === 'ready' ? state.account : null;
  const showError = (message: string | null) => { error.hidden = !message; error.textContent = message ? t(message) : ''; };
  const paint = () => {
    const current = account();
    status.textContent = busy && !attemptId ? t('Loading…') : current ? t('Connected') + ' · @' + current.login :
      state?.state === 'missing' ? t('GitHub CLI is not installed.') : state?.state === 'unavailable' ? t('GitHub CLI could not verify your account. Refresh or sign in again.') : t('Sign in needed');
    connected.hidden = !current || !!fixedUrl;
    get('githubCliInstallGuide').hidden = state?.state !== 'missing';
    signIn.hidden = !state || state.state === 'missing' || !!attemptId || !api.githubCliLoginStart || !api.githubCliLoginPoll;
    login.hidden = !attemptId;
    refresh.disabled = busy || linking || !!attemptId;
    signIn.disabled = busy || linking;
    install.disabled = busy || linking;
    signIn.textContent = t(current ? 'Add account' : 'Sign in with GitHub');
    disconnect.hidden = !(state?.accounts.length || current) || !api.githubCliLogout;
    disconnect.disabled = busy || linking || !!attemptId;
    const priorSelection = accounts.value;
    accounts.replaceChildren();
    for (const row of state?.accounts ?? []) {
      const option = document.createElement('option');
      option.value = row.login; option.textContent = '@' + row.login; option.selected = row.active; accounts.append(option);
    }
    if (priorSelection && [...accounts.options].some(option => option.value === priorSelection) && !busy) accounts.value = priorSelection;
    accounts.hidden = (state?.accounts.length ?? 0) < 2 || !api.githubCliSwitch;
    switchButton.hidden = accounts.hidden;
    accounts.disabled = busy || linking || !!attemptId;
    switchButton.disabled = accounts.disabled;
    search.disabled = busy || linking || !!attemptId;
    const scrollTop = list.scrollTop;
    list.replaceChildren();
    const needle = search.value.trim().toLowerCase();
    const matches = repos.filter(row => row.name.toLowerCase().includes(needle));
    if (current && !fixedUrl && !matches.length && !busy) {
      const note = document.createElement('p');
      note.textContent = t(hasMore ? 'No matching repositories on loaded pages. Load more or enter a repository URL.' : 'No matching repositories. You can enter a repository URL.');
      list.append(note);
    }
    for (const repo of matches) {
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'btn chatgpt-sync-choice';
      button.textContent = repo.name + (repo.private ? ' · 🔒' : '');
      button.disabled = busy || linking || !!attemptId || !!fixedUrl;
      button.addEventListener('click', () => {
        if (!button.disabled && current) {
          selectedRepo = { id: repo.id, url: repo.url, accountId: current.accountId };
          url.value = repo.url; url.focus(); changed();
        }
      });
      list.append(button);
    }
    list.scrollTop = scrollTop;
    more.hidden = !hasMore || !current || !!fixedUrl || !api.githubCliRepositories;
    more.disabled = busy || linking || !!attemptId;
    changed();
  };
  const valid = (version: number) => active && epoch === version;
  const load = async (version: number, next: number) => {
    const current = account();
    if (!current || !api.githubCliRepositories || fixedUrl) return;
    const reply = await api.githubCliRepositories(current.accountId, next);
    if (!valid(version)) return;
    if (!reply.ok) throw new Error(reply.error);
    repos = [...new Map([...repos, ...reply.data.repositories].map(row => [row.id, row])).values()];
    page = next; hasMore = reply.data.hasMore;
  };
  const accept = async (value: GitHubCliStatus, version: number) => {
    if (!valid(version)) return;
    if (value.state === 'ready') {
      if (lastAccountId !== undefined && lastAccountId !== value.account.accountId && selectedRepo) {
        if (!fixedUrl && url.value.trim() === selectedRepo.url) url.value = '';
        selectedRepo = undefined;
      }
      lastAccountId = value.account.accountId;
    }
    state = value; repos = []; page = 0; hasMore = value.state === 'ready' && !fixedUrl;
    await load(version, 1);
  };
  const perform = async (operation: (version: number) => Promise<void>) => {
    if (!active || busy || linking || attemptId) return;
    const version = ++epoch; busy = true; showError(null); paint();
    try { await operation(version); }
    catch (err) { if (valid(version)) showError(err instanceof Error ? err.message : String(err)); }
    finally { if (valid(version)) { busy = false; paint(); } }
  };
  const check = () => void perform(async version => {
    if (!api.githubCliStatus) { state = { state: 'unavailable', accounts: [] }; throw new Error('GitHub CLI could not verify your account. Refresh or sign in again.'); }
    const saved = state?.accounts ?? [];
    state = { state: 'unavailable', accounts: saved }; repos = []; hasMore = false;
    const reply = await api.githubCliStatus();
    if (!valid(version)) return;
    if (!reply.ok) throw new Error(reply.error);
    await accept(reply.data, version);
  });
  const clearLogin = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined; code.textContent = '';
    attemptId = null; openedDevice = false;
  };
  const handleLogin = async (value: GitHubCliLogin, version: number) => {
    if (!valid(version)) {
      if (value.state === 'pending') void api.githubCliLoginCancel?.(value.attemptId).catch(() => undefined);
      return;
    }
    if (value.state === 'pending') {
      if (!attemptId) { loginPollErrors = 0; loginDeadline = Date.now() + 15 * 60_000; }
      attemptId = value.attemptId; code.textContent = value.userCode ?? ''; paint();
      if (value.userCode && !openedDevice) {
        openedDevice = true;
        // gh's non-interactive web flow prints the URL rather than opening it.
        void api.githubCliLoginBrowser?.().then(reply => { if (valid(version) && !reply.ok) showError(reply.error); }).catch(() => undefined);
      }
      timer = setTimeout(async () => {
        if (!valid(version) || !attemptId) return;
        try {
          if (Date.now() >= loginDeadline) throw new Error('GitHub sign-in did not complete. Try again.');
          const reply = await api.githubCliLoginPoll!(attemptId);
          if (!valid(version)) return;
          if (!reply.ok) throw new Error(reply.error);
          loginPollErrors = 0;
          await handleLogin(reply.data, version);
        } catch (err) {
          if (valid(version)) {
            if (attemptId && ++loginPollErrors < 3 && Date.now() < loginDeadline) {
              await handleLogin({ state: 'pending', attemptId, userCode: code.textContent || null }, version);
              return;
            }
            const id = attemptId; clearLogin();
            if (id) void api.githubCliLoginCancel?.(id).catch(() => undefined);
            showError(err instanceof Error ? err.message : String(err)); paint();
          }
        }
      }, 1000);
      return;
    }
    clearLogin();
    busy = true; paint();
    try {
      if (value.state === 'failed') throw new Error('GitHub sign-in did not complete. Try again.');
      await accept(value.status, version);
      if (value.status.state !== 'ready') throw new Error('GitHub sign-in did not complete. Try again.');
    } finally { if (valid(version)) { busy = false; paint(); } }
  };
  refresh.addEventListener('click', check);
  install.addEventListener('click', () => void perform(async () => {
    const reply = await api.githubCliInstallHelp?.(); if (reply && !reply.ok) throw new Error(reply.error);
  }));
  signIn.addEventListener('click', () => void perform(async version => {
    const reply = await api.githubCliLoginStart!();
    if (!reply.ok) throw new Error(reply.error);
    await handleLogin(reply.data, version);
  }));
  browser.addEventListener('click', () => { if (attemptId) void api.githubCliLoginBrowser?.().then(reply => { if (!reply.ok) showError(reply.error); }).catch(() => undefined); });
  cancel.addEventListener('click', () => {
    if (!attemptId) return;
    const id = attemptId; const version = ++epoch; clearLogin(); busy = true; paint();
    void Promise.resolve(api.githubCliLoginCancel?.(id)).catch(() => undefined).finally(() => {
      if (valid(version)) { busy = false; paint(); check(); }
    });
  });
  switchButton.addEventListener('click', () => {
    const selected = accounts.value;
    if (!selected || selected === account()?.login) return;
    if (!window.confirm(t('Switch GitHub CLI account? Other apps using GitHub CLI will also be affected.'))) return;
    void perform(async version => {
      state = { state: 'unavailable', accounts: state?.accounts ?? [] }; repos = []; hasMore = false;
      const reply = await api.githubCliSwitch!(selected);
      if (!reply.ok) throw new Error(reply.error);
      await accept(reply.data, version);
    });
  });
  disconnect.addEventListener('click', () => {
    const loginName = account()?.login ?? state?.accounts.find(row => row.active)?.login ?? accounts.value;
    if (!loginName || !window.confirm(t('Sign out of GitHub CLI on this computer? Other apps using this login will also be affected.'))) return;
    void perform(async version => {
      state = { state: 'unavailable', accounts: state?.accounts ?? [] }; repos = []; hasMore = false;
      const reply = await api.githubCliLogout!(loginName);
      if (!reply.ok) throw new Error(reply.error);
      await accept(reply.data, version);
    });
  });
  more.addEventListener('click', () => void perform(version => load(version, page + 1)));
  search.addEventListener('input', paint);
  url.addEventListener('input', () => { selectedRepo = undefined; if (active) changed(); });
  panel.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.target as HTMLElement | null)?.tagName === 'INPUT') event.preventDefault();
  });
  return {
    get account(): GitHubCliAccount | null { return account(); },
    get busy() { return busy || !!attemptId; },
    get selectedRepositoryId() {
      return selectedRepo && selectedRepo.accountId === account()?.accountId && selectedRepo.url === url.value.trim() ? selectedRepo.id : undefined;
    },
    setLinking(value: boolean) { linking = value; paint(); },
    open(repository?: string) {
      const id = attemptId;
      active = true; ++epoch; fixedUrl = repository; state = null; repos = []; page = 0; hasMore = false; busy = false; linking = false;
      selectedRepo = undefined; lastAccountId = undefined; search.value = ''; clearLogin(); showError(null); paint();
      if (id) void Promise.resolve(api.githubCliLoginCancel?.(id)).catch(() => undefined).then(check);
      else check();
    },
    close() {
      active = false; ++epoch; const id = attemptId; clearLogin();
      if (id) void api.githubCliLoginCancel?.(id).catch(() => undefined);
      state = null; repos = []; busy = false; linking = false; paint();
    }
  };
}
