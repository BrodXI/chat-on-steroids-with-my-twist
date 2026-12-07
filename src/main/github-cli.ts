/**
 * Account-level GitHub CLI integration: fixed argv, no shell, no token extraction,
 * no generic API proxy exposed to the renderer. Remote project creation verifies
 * live GitHub numeric identities before updating the local catalog.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { z } from 'zod';
import { ghExecutable } from './github-cli-executable.js';
import { parseGitHubRepository } from './github-project.js';
import type { GitHubCliAccount, GitHubCliBinding, GitHubCliLogin, GitHubCliRepoPage, GitHubCliSavedAccount, GitHubCliStatus } from '../shared/github-cli.js';
import type { GitHubRepoChoice } from '../shared/github-native.js';

const host = 'github.com';
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const loginName = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,98}[A-Za-z0-9])?$/);
const userSchema = z.object({ id: positive, login: loginName });
const repoSchema = z.object({ id: positive, full_name: z.string().max(140), private: z.boolean(), default_branch: z.string().max(300), html_url: z.string().max(300) });
const accountsSchema = z.array(z.object({ login: loginName, active: z.boolean(), state: z.string().optional() })).max(100);

/** Do not silently select an ambient automation credential instead of saved CLI login. */
export function githubCliEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => !/^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|GH_HOST|GH_REPO|GH_DEBUG|GH_FORCE_TTY|GH_PAGER|PAGER|GH_BROWSER|BROWSER)$/i.test(name)));
  return { ...env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_NO_EXTENSION_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' };
}
interface Result { code: number; stdout: string; stderr: string }
type Runner = (args: string[]) => Promise<Result>;
interface LoginProcess { cancel(): void }
type Launcher = (onText: (text: string) => void, onExit: (success: boolean) => void) => LoginProcess;

const run: Runner = args => new Promise((resolve, reject) => {
  const executable = ghExecutable();
  if (!executable) { reject(Object.assign(new Error('GitHub CLI is not installed.'), { code: 'ENOENT' })); return; }
  execFile(executable, args, { cwd: os.homedir(), env: githubCliEnvironment(), windowsHide: true,
    encoding: 'utf8', timeout: 25_000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
    if (error && typeof error.code !== 'number') { reject(error); return; }
    resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
  });
});
const launch: Launcher = (onText, onExit) => {
  const executable = ghExecutable();
  if (!executable) throw new Error('GitHub CLI is not installed.');
  const child = spawn(executable, ['auth', 'login', '--hostname', host, '--web', '--git-protocol', 'https', '--skip-ssh-key'],
    { cwd: os.homedir(), env: githubCliEnvironment(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', onText); child.stderr.on('data', onText);
  child.once('error', () => onExit(false));
  child.once('close', code => onExit(code === 0));
  return { cancel: () => { child.kill(); } };
};
function choice(raw: z.infer<typeof repoSchema>): GitHubRepoChoice {
  const url = parseGitHubRepository(raw.html_url).url;
  if (url.slice('https://github.com/'.length).toLowerCase() !== raw.full_name.toLowerCase())
    throw new Error('GitHub repository identity did not match.');
  return { id: raw.id, name: raw.full_name, url, private: raw.private, defaultBranch: raw.default_branch };
}
function json<T extends z.ZodType>(result: Result, schema: T): z.output<T> {
  if (result.code !== 0) throw new Error('GitHub CLI request failed. Check your account and repository access, then refresh.');
  try { return schema.parse(JSON.parse(result.stdout)); }
  catch { throw new Error('GitHub CLI returned an unexpected response. Update GitHub CLI and refresh.'); }
}
const repoFields = '{id,full_name,private,default_branch,html_url}';
type Attempt = { id: string; code: string | null; state: 'pending' | 'success' | 'failed'; tail: string; process?: LoginProcess; timeout?: ReturnType<typeof setTimeout>; result?: GitHubCliStatus };

export class GitHubCliService {
  private attempt: Attempt | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly runner: Runner = run, private readonly launcher: Launcher = launch) {}
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => undefined);
    return next;
  }
  private request(endpoint: string, jq: string) {
    return this.runner(['api', '--hostname', host, '--method', 'GET', endpoint, '--jq', jq]);
  }
  private async current(): Promise<GitHubCliAccount> {
    const user = json(await this.request('user', '{id,login}'), userSchema);
    return { accountId: user.id, login: user.login };
  }
  async status(): Promise<GitHubCliStatus> {
    let accounts: GitHubCliSavedAccount[] = [];
    try {
      if ((await this.runner(['--version'])).code !== 0) return { state: 'unavailable', accounts };
    } catch (error) {
      return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable', accounts };
    }
    let auth: Result | undefined;
    let knownAccounts = false;
    try {
      auth = await this.runner(['auth', 'status', '--hostname', host, '--json', 'hosts', '--jq', '.hosts["github.com"] // [] | map({login,active,state})']);
      if (auth.code === 0) { accounts = accountsSchema.parse(JSON.parse(auth.stdout)).map(({ login, active }) => ({ login, active })); knownAccounts = true; }
    } catch { /* Older gh builds lack JSON status; live /user verification still works. */ }
    try {
      const account = await this.current();
      if (!accounts.some(row => row.login.toLowerCase() === account.login.toLowerCase())) accounts.push({ login: account.login, active: true });
      return { state: 'ready', account, accounts: accounts.map(row => ({ ...row, active: row.login.toLowerCase() === account.login.toLowerCase() })) };
    } catch {
      if (!knownAccounts) {
        try {
          const plain = await this.runner(['auth', 'status', '--hostname', host]);
          if (plain.code !== 0 && /not logged (?:in|into)|no accounts|not authenticated/i.test(plain.stderr + plain.stdout))
            return { state: 'signed-out', accounts };
        } catch { /* Do not infer signed-out from a network or executable failure. */ }
      }
      return { state: knownAccounts && accounts.length === 0 ? 'signed-out' : 'unavailable', accounts };
    }
  }
  private async assertAccount(expected: number): Promise<GitHubCliAccount> {
    if (this.attempt?.state === 'pending') throw new Error('Finish or cancel the current GitHub sign-in first.');
    const account = await this.current();
    if (account.accountId !== expected) throw new Error('GitHub account changed. Refresh and select the repository again.');
    return account;
  }
  repositories(accountId: number, page: number): Promise<GitHubCliRepoPage> {
    return this.serial(async () => {
      await this.assertAccount(accountId);
      const rows = json(await this.request('user/repos?per_page=100&sort=updated&affiliation=owner,collaborator,organization_member&page=' + page,
        'map(' + repoFields + ')'), z.array(repoSchema).max(100));
      await this.assertAccount(accountId);
      // One malformed or renamed row should not hide every otherwise accessible repo.
      const repositories = rows.flatMap(row => { try { return [choice(row)]; } catch { return []; } });
      return { repositories, hasMore: rows.length === 100 && page < 100 };
    });
  }
  verifyRepository(input: string, accountId: number): Promise<{ repository: GitHubRepoChoice; binding: GitHubCliBinding }> {
    return this.serial(async () => {
      const { url } = parseGitHubRepository(input);
      await this.assertAccount(accountId);
      const repository = choice(json(await this.request('repos/' + url.slice('https://github.com/'.length), repoFields), repoSchema));
      if (repository.url.toLowerCase() !== url.toLowerCase()) throw new Error('GitHub repository identity changed. Refresh and select the repository again.');
      await this.assertAccount(accountId);
      return { repository, binding: { accountId, repositoryId: repository.id } };
    });
  }
  /** Read only the exact run in the repository selected by this account. */
  inspectRun(input: string, binding: GitHubCliBinding, runId: string): Promise<{ status: string; conclusion: string | null }> {
    return this.serial(async () => {
      if (!/^[1-9]\d{0,19}$/.test(runId)) throw new Error('Invalid GitHub Actions run ID.');
      const { url } = parseGitHubRepository(input);
      const endpoint = 'repos/' + url.slice('https://github.com/'.length);
      await this.assertAccount(binding.accountId);
      const repository = choice(json(await this.request(endpoint, repoFields), repoSchema));
      if (repository.id !== binding.repositoryId || repository.url.toLowerCase() !== url.toLowerCase())
        throw new Error('GitHub repository identity changed. Refresh and select the repository again.');
      const data = json(await this.request(endpoint + '/actions/runs/' + runId, '{status,conclusion}'), z.object({ status: z.string(), conclusion: z.string().nullable() }));
      await this.assertAccount(binding.accountId);
      return data;
    });
  }
  async switchAccount(login: string): Promise<GitHubCliStatus> {
    return this.serial(async () => {
      if (this.attempt?.state === 'pending') throw new Error('Finish or cancel the current GitHub sign-in first.');
      const saved = await this.status();
      if (!saved.accounts.some(row => row.login.toLowerCase() === login.toLowerCase())) throw new Error('Select an existing GitHub CLI account.');
      const result = await this.runner(['auth', 'switch', '--hostname', host, '--user', loginName.parse(login)]);
      if (result.code !== 0) throw new Error('Could not switch GitHub CLI accounts. Refresh and try again.');
      return this.status();
    });
  }
  async logout(login: string): Promise<GitHubCliStatus> {
    return this.serial(async () => {
      if (this.attempt?.state === 'pending') throw new Error('Finish or cancel the current GitHub sign-in first.');
      const saved = await this.status();
      if (!saved.accounts.some(row => row.login.toLowerCase() === login.toLowerCase())) throw new Error('Select an existing GitHub CLI account.');
      const result = await this.runner(['auth', 'logout', '--hostname', host, '--user', loginName.parse(login)]);
      if (result.code !== 0) throw new Error('Could not sign out of GitHub CLI. Refresh and try again.');
      return this.status();
    });
  }
  startLogin(): Promise<GitHubCliLogin> {
    return this.serial(async () => this.beginLogin());
  }
  private beginLogin(): GitHubCliLogin {
    if (this.attempt?.state === 'pending') return { state: 'pending', attemptId: this.attempt.id, userCode: this.attempt.code };
    const attempt: Attempt = { id: randomUUID(), code: null, state: 'pending', tail: '' };
    this.attempt = attempt;
    const finish = (success: boolean) => {
      if (attempt.state !== 'pending') return;
      attempt.state = success ? 'success' : 'failed';
      attempt.code = null; attempt.tail = '';
      clearTimeout(attempt.timeout);
    };
    try {
      attempt.process = this.launcher(chunk => {
        if (this.attempt !== attempt || attempt.state !== 'pending') return;
        attempt.tail = (attempt.tail + chunk).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').slice(-2048);
        const code = /(?:one-time code|device code)\s*:\s*([A-Z0-9]{4}-[A-Z0-9]{4})/i.exec(attempt.tail)?.[1];
        if (code) attempt.code = code.toUpperCase();
      }, finish);
      if (attempt.state === 'pending') {
        attempt.timeout = setTimeout(() => { finish(false); attempt.process?.cancel(); }, 15 * 60_000);
        attempt.timeout.unref();
      }
    } catch { finish(false); }
    if (attempt.state === 'failed') return { state: 'failed' };
    return { state: 'pending', attemptId: attempt.id, userCode: attempt.code };
  }
  pollLogin(id: string): Promise<GitHubCliLogin> {
    return this.serial(async () => {
      const attempt = this.attempt;
      if (!attempt || attempt.id !== id || attempt.state === 'failed') return { state: 'failed' };
      if (attempt.state === 'pending') return { state: 'pending', attemptId: id, userCode: attempt.code };
      const status = attempt.result ?? await this.status();
      if (this.attempt !== attempt) return { state: 'failed' };
      attempt.result = status;
      return { state: 'finished', status };
    });
  }
  cancelLogin(id?: string): void {
    const attempt = this.attempt;
    if (!attempt || (id && id !== attempt.id)) return;
    this.attempt = null;
    clearTimeout(attempt.timeout);
    attempt.code = null; attempt.tail = '';
    if (attempt.state === 'pending') { attempt.state = 'failed'; attempt.process?.cancel(); }
  }
}
export const githubCli = new GitHubCliService();
