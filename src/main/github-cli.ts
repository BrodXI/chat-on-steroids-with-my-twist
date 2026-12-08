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
import type { GitHubCliAccount, GitHubCliBinding, GitHubCliDashboard, GitHubCliLogin, GitHubCliRepoPage, GitHubCliSavedAccount, GitHubCliStatus, GitHubDashboardGroup, GitHubDashboardSection, GitHubRunDiagnostics, GitHubRunArtifacts, GitHubWorkflowAction, GitHubWorkflowActionResult, GitHubDevelopmentContext } from '../shared/github-cli.js';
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
    if (error && typeof error.code !== 'number') { reject(Object.assign(new Error('GitHub CLI request failed. Check your account and repository access, then refresh.'), { code: error.code })); return; }
    resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
  });
});
const launch: Launcher = (onText, onExit) => {
  const executable = ghExecutable();
  if (!executable) throw new Error('GitHub CLI is not installed.');
  const child = spawn(executable, ['auth', 'login', '--hostname', host, '--web', '--skip-ssh-key', '--clipboard=false'],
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
const dashboardRow = z.object({
  label: z.string().max(1000), detail: z.string().max(4000), ref: z.string().max(500),
  state: z.string().max(50).optional(), status: z.string().max(50).optional(),
  conclusion: z.string().max(50).nullable().optional(), runAttempt: positive.optional()
});
const numericRef = z.string().regex(/^[1-9]\d{0,15}$/).refine(value => Number.isSafeInteger(Number(value)));
const shaRef = z.string().regex(/^[0-9a-f]{40}$/);
const branchRef = z.string().min(1).max(300).refine(value =>
  !/[\s\u0000-\u001f\u007f~^:?*\[\]\\]/.test(value) && !value.includes('..') &&
  !value.includes('@{') && value !== '@' && !value.startsWith('-') &&
  value.split('/').every(part => part !== '' && !part.startsWith('.') && !part.endsWith('.') && !part.endsWith('.lock')));
export const githubWorkflowActionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('dispatch'), workflowId: numericRef, branch: branchRef }).strict(),
  z.object({ kind: z.literal('retry_failed'), runId: numericRef, runAttempt: positive }).strict(),
  z.object({ kind: z.literal('cancel_run'), runId: numericRef, runAttempt: positive }).strict()
]);
const workflowRunSchema = z.object({ id: positive, repositoryId: positive, status: z.string(), conclusion: z.string().nullable(), runAttempt: positive });
const retryable = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required']);
const cancellable = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
const actionUnavailable = 'GitHub workflow action is no longer available. Refresh and try again.';
const actionUnconfirmed = 'GitHub workflow request could not be confirmed. Refresh before trying again.';
const contextInvalid = 'Invalid GitHub development context.';
const contextChanged = 'GitHub development context changed. Refresh and try again.';
/** Core supplies validated suffixes from its closed read action union; do not accept
 * arbitrary endpoint URLs, query strings, HTTP methods or gh arguments. */
function coreReadSuffix(suffix: string): string {
  const pages = 'per_page=25&page=(?:[1-9]|[1-9]\\d|100)';
  const ids = '[1-9]\\d{0,15}';
  const list = new RegExp('^/(?:branches|actions/workflows|releases)\\?' + pages + '$');
  const issues = new RegExp('^/(?:pulls|issues)\\?state=all&' + pages + '$');
  const runs = new RegExp('^/actions/runs\\?' + pages + '(?:&branch=([A-Za-z0-9_.%/-]+))?$');
  const run = new RegExp('^/actions/runs/(' + ids + ')(?:/(?:jobs|artifacts)\\?' + pages + ')?$');
  const git = /^\/git\/(?:commits\/[0-9a-f]{40}|trees\/[0-9a-f]{40}\?recursive=1)$/;
  if (list.test(suffix) || issues.test(suffix) || git.test(suffix)) return suffix;
  const runMatch = run.exec(suffix);
  if (runMatch && numericRef.safeParse(runMatch[1]).success) return suffix;
  const decodeBranch = (raw: string) => {
    const decoded = decodeURIComponent(raw);
    return branchRef.safeParse(decoded).success && encodeURIComponent(decoded) === raw;
  };
  try {
    const runList = runs.exec(suffix);
    if (runList && (!runList[1] || decodeBranch(runList[1]))) return suffix;
    const branch = /^\/branches\/([^/?#]+)$/.exec(suffix);
    if (branch && decodeBranch(branch[1]!)) return suffix;
    const file = /^\/contents\/([^?#]+)\?ref=[0-9a-f]{40}$/.exec(suffix);
    if (file && file[1]!.split('/').every(part => {
      const decoded = decodeURIComponent(part);
      return !!decoded && decoded !== '.' && decoded !== '..' && decoded.toLowerCase() !== '.git' &&
        !/[\\/\u0000-\u001f\u007f]/.test(decoded) && encodeURIComponent(decoded) === part;
    })) return suffix;
  } catch { /* malformed percent encoding */ }
  throw new Error('Invalid GitHub Core read endpoint.');
}
type DashboardQuery = { section: GitHubDashboardSection; suffix: string; jq: string };
function dashboardQueries(branch: string): DashboardQuery[] {
  return [
    { section: 'branches', suffix: '/branches?per_page=12', jq: 'map({label:.name,detail:(.commit.sha[0:12]),ref:.name})' },
    { section: 'commits', suffix: '/commits?per_page=8&sha=' + encodeURIComponent(branch), jq: 'map({label:(.commit.message|split("\\n")[0][0:500]),detail:(.sha[0:12]+" · "+(.commit.author.date // "")),ref:.sha})' },
    { section: 'pulls', suffix: '/pulls?state=open&sort=updated&per_page=10', jq: 'map({label:("#"+(.number|tostring)+" "+.title),detail:((.head.ref // "")+" → "+(.base.ref // "")+(if .draft then " · draft" else "" end)),ref:(.number|tostring)})' },
    { section: 'issues', suffix: '/issues?state=open&sort=updated&per_page=50', jq: 'map(select(.pull_request == null)|{label:("#"+(.number|tostring)+" "+.title),detail:(.updated_at // ""),ref:(.number|tostring)})[:12]' },
    { section: 'workflows', suffix: '/actions/workflows?per_page=12', jq: '.workflows|map({label:.name,detail:.state,ref:(.id|tostring),state:.state})' },
    { section: 'runs', suffix: '/actions/runs?per_page=12', jq: '.workflow_runs|map({label:(.name // .display_title // "Run"),detail:((.conclusion // .status)+" · "+(.head_branch // "")+" · "+(.head_sha[0:12])),ref:(.id|tostring),status:.status,conclusion:.conclusion,runAttempt:.run_attempt})' },
    { section: 'releases', suffix: '/releases?per_page=5', jq: 'map({label:(.tag_name+" · "+(.name // "")),detail:((if .draft then "draft · " elif .prerelease then "prerelease · " else "" end)+([.assets[:8][]|.name]|join(", "))[0:3000]),ref:.tag_name})' }
  ];
}
/** Build links only to the catalog repository, never to untrusted API-returned URLs. */
export function githubDashboardUrl(input: string, section: GitHubDashboardSection | 'repository', ref?: string): string {
  const { url } = parseGitHubRepository(input);
  const overview = { repository: '', branches: '/branches', commits: '/commits', pulls: '/pulls', issues: '/issues', workflows: '/actions', runs: '/actions', releases: '/releases' }[section];
  if (ref === undefined) return url + overview;
  if (section === 'commits' && /^[0-9a-f]{40}$/.test(ref)) return url + '/commit/' + ref;
  if ((section === 'pulls' || section === 'issues' || section === 'runs' || section === 'workflows') && /^[1-9]\d{0,19}$/.test(ref)) {
    // Numeric workflow IDs are not a stable browser route; open the Actions page.
    if (section === 'workflows') return url + '/actions';
    return url + ({ pulls: '/pull/', issues: '/issues/', runs: '/actions/runs/' }[section]) + ref;
  }
  if ((section === 'branches' || section === 'releases') && ref.length > 0 && ref.length <= 500 &&
      !/[\u0000-\u0020\u007f\\]/.test(ref) && ref.split('/').every(part => part !== '' && part !== '.' && part !== '..')) {
    return url + (section === 'branches' ? '/tree/' : '/releases/tag/') + encodeURIComponent(ref);
  }
  throw new Error('Invalid GitHub dashboard link.');
}
type Attempt = { id: string; code: string | null; state: 'pending' | 'success' | 'failed'; tail: string; process?: LoginProcess; timeout?: ReturnType<typeof setTimeout>; result?: GitHubCliStatus };

export class GitHubCliService {
  private attempt: Attempt | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private revision = 0;
  private loginCancellation = 0;
  /** Invalidates in-flight local authorization proofs across app-controlled account transitions. */
  get authorityRevision(): number { return this.revision; }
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
      if (auth.stdout.trim()) { accounts = accountsSchema.parse(JSON.parse(auth.stdout)).map(({ login, active }) => ({ login, active })); knownAccounts = true; }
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
      if (!Number.isInteger(page) || page < 1 || page > 100) throw new Error('Invalid GitHub repository page.');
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
  /** Bounded read-only dashboard. A refused section is unavailable, never a fabricated empty list. */
  dashboard(input: string, accountId: number, expectedRepositoryId?: number): Promise<GitHubCliDashboard> {
    return this.serial(async () => {
      const { url } = parseGitHubRepository(input);
      const endpoint = 'repos/' + url.slice('https://github.com/'.length);
      await this.assertAccount(accountId);
      const repository = choice(json(await this.request(endpoint, repoFields), repoSchema));
      if (repository.url.toLowerCase() !== url.toLowerCase() || (expectedRepositoryId !== undefined && repository.id !== expectedRepositoryId))
        throw new Error('GitHub repository identity changed. Refresh and select the repository again.');
      const queries = dashboardQueries(repository.defaultBranch);
      const sections: GitHubDashboardGroup[] = [];
      // No background polling or unbounded fan-out; fetch only while the user requests a dashboard.
      for (let i = 0; i < queries.length; i += 3) {
        sections.push(...await Promise.all(queries.slice(i, i + 3).map(async query => {
          try {
            const rows = json(await this.request(endpoint + query.suffix, query.jq), z.array(dashboardRow).max(12));
            return { section: query.section, rows, unavailable: false };
          } catch { return { section: query.section, rows: [], unavailable: true }; }
        })));
      }
      await this.assertAccount(accountId);
      return { repository, sections, checkedAt: Date.now() };
    });
  }
  private async boundRepository(input: string, binding: GitHubCliBinding): Promise<string> {
    const { url } = parseGitHubRepository(input);
    const endpoint = 'repos/' + url.slice('https://github.com/'.length);
    await this.assertAccount(binding.accountId);
    const repository = choice(json(await this.request(endpoint, repoFields), repoSchema));
    if (repository.id !== binding.repositoryId || repository.url.toLowerCase() !== url.toLowerCase())
      throw new Error('GitHub repository identity changed. Refresh and select the repository again.');
    return endpoint;
  }
  /** Account-bound read capability for the Core tools only. Each request is independently
   * serialized and rechecks the catalog and GitHub account before and after returning data. */
  async coreReadRepository(input: string, binding: GitHubCliBinding, revalidate: () => Promise<void>) {
    const revision = this.authorityRevision;
    const checkRevision = () => {
      if (this.authorityRevision !== revision) throw new Error('GitHub account changed. Refresh and select the repository again.');
    };
    const verified = await this.verifyRepository(input, binding.accountId);
    if (verified.binding.repositoryId !== binding.repositoryId)
      throw new Error('GitHub repository identity changed. Refresh and select the repository again.');
    await revalidate();
    checkRevision();
    return {
      info: verified.repository,
      get: <T extends z.ZodType>(suffix: string, schema: T): Promise<z.output<T>> => this.serial(async () => {
        const safeSuffix = coreReadSuffix(suffix);
        checkRevision();
        const endpoint = await this.boundRepository(input, binding);
        await revalidate();
        const result = json(await this.runner(['api', '--hostname', host, '--method', 'GET', endpoint + safeSuffix]), schema);
        await this.boundRepository(input, binding);
        await this.assertAccount(binding.accountId);
        await revalidate();
        checkRevision();
        return result;
      })
    };
  }
  private async exactRun(endpoint: string, binding: GitHubCliBinding, runId: string) {
    numericRef.parse(runId);
    const value = json(await this.request(endpoint + '/actions/runs/' + runId,
      '{id,repositoryId:.repository.id,status,conclusion,runAttempt:.run_attempt}'), workflowRunSchema);
    if (String(value.id) !== runId || value.repositoryId !== binding.repositoryId) throw new Error(actionUnavailable);
    return value;
  }
  /** Resolve a meaningful confirmation target in the main process, not from renderer labels. */
  describeWorkflowAction(input: string, binding: GitHubCliBinding, raw: GitHubWorkflowAction): Promise<{ login: string; path: string; branch: string | null }> {
    return this.serial(async () => {
      const action = githubWorkflowActionSchema.parse(raw);
      const endpoint = await this.boundRepository(input, binding);
      const safeDisplay = (value: string) => value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '?');
      let path: string, branch: string | null;
      if (action.kind === 'dispatch') {
        const workflow = json(await this.request(endpoint + '/actions/workflows/' + action.workflowId, '{id,state,path}'),
          z.object({ id: positive, state: z.string(), path: z.string().min(1).max(500) }));
        if (String(workflow.id) !== action.workflowId || workflow.state !== 'active') throw new Error(actionUnavailable);
        path = workflow.path; branch = action.branch;
      } else {
        const value = json(await this.request(endpoint + '/actions/runs/' + action.runId,
          '{id,repositoryId:.repository.id,runAttempt:.run_attempt,path,branch:.head_branch}'),
          z.object({ id: positive, repositoryId: positive, runAttempt: positive, path: z.string().min(1).max(500), branch: z.string().max(300).nullable() }));
        if (String(value.id) !== action.runId || value.repositoryId !== binding.repositoryId || value.runAttempt !== action.runAttempt) throw new Error(actionUnavailable);
        path = value.path; branch = value.branch;
      }
      const account = await this.assertAccount(binding.accountId);
      return { login: account.login, path: safeDisplay(path), branch: branch === null ? null : safeDisplay(branch) };
    });
  }
  /** Fixed workflow mutations, never a generic CLI proxy. A failed POST may already have reached GitHub. */
  workflowAction(input: string, binding: GitHubCliBinding, raw: GitHubWorkflowAction, revalidate?: () => Promise<void>): Promise<GitHubWorkflowActionResult> {
    return this.serial(async () => {
      const action = githubWorkflowActionSchema.parse(raw);
      const endpoint = await this.boundRepository(input, binding);
      let args: string[];
      if (action.kind === 'dispatch') {
        const workflow = json(await this.request(endpoint + '/actions/workflows/' + action.workflowId, '{id,state}'),
          z.object({ id: positive, state: z.string() }));
        if (String(workflow.id) !== action.workflowId || workflow.state !== 'active') throw new Error(actionUnavailable);
        const branch = json(await this.request(endpoint + '/branches/' + encodeURIComponent(action.branch), '{name,sha:.commit.sha}'),
          z.object({ name: branchRef, sha: shaRef }));
        if (branch.name !== action.branch) throw new Error(actionUnavailable);
        args = [endpoint + '/actions/workflows/' + action.workflowId + '/dispatches', '--raw-field', 'ref=' + branch.name];
      } else {
        const run = await this.exactRun(endpoint, binding, action.runId);
        if (run.runAttempt !== action.runAttempt) throw new Error(actionUnavailable);
        if (action.kind === 'retry_failed') {
          if (run.status !== 'completed' || !run.conclusion || !retryable.has(run.conclusion)) throw new Error(actionUnavailable);
        } else if (!cancellable.has(run.status) || run.conclusion !== null) throw new Error(actionUnavailable);
        args = [endpoint + '/actions/runs/' + action.runId + (action.kind === 'retry_failed' ? '/rerun-failed-jobs' : '/cancel')];
      }
      await this.assertAccount(binding.accountId);
      await revalidate?.();
      try {
        const result = await this.runner(['api', '--hostname', host, '--method', 'POST', ...args]);
        if (result.code !== 0) throw new Error(actionUnconfirmed);
        await this.assertAccount(binding.accountId);
      } catch { throw new Error(actionUnconfirmed); }
      return { state: 'accepted' };
    });
  }
  /** On-demand artifact metadata only; never retrieves an archive or trusts an API-supplied URL. */
  runArtifacts(input: string, binding: GitHubCliBinding, runId: string): Promise<GitHubRunArtifacts> {
    return this.serial(async () => {
      numericRef.parse(runId);
      const endpoint = await this.boundRepository(input, binding);
      await this.exactRun(endpoint, binding, runId);
      const data = json(await this.request(endpoint + '/actions/runs/' + runId + '/artifacts?per_page=20',
        '{total_count,artifacts:[.artifacts[]|{id,name,sizeBytes:.size_in_bytes,expired,expiresAt:.expires_at}]}'),
        z.object({ total_count: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          artifacts: z.array(z.object({ id: positive, name: z.string().max(1000),
            sizeBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), expired: z.boolean(),
            expiresAt: z.string().max(100).nullable() })).max(20) }));
      await this.assertAccount(binding.accountId);
      return { artifacts: data.artifacts, more: data.total_count > data.artifacts.length };
    });
  }
  /** Resolve a user-selected context against the exact repository; cross-fork PRs retain SHA, not an unrelated local branch. */
  verifyDevelopmentContext(input: string, binding: GitHubCliBinding, kind: GitHubDevelopmentContext['kind'], ref: string): Promise<GitHubDevelopmentContext> {
    return this.serial(async () => {
      if (!(kind === 'branch' ? branchRef : kind === 'commit' ? shaRef : numericRef).safeParse(ref).success ||
          !['branch', 'commit', 'pull', 'issue'].includes(kind)) throw new Error(contextInvalid);
      const endpoint = await this.boundRepository(input, binding);
      let headSha: string | undefined, branch: string | undefined;
      if (kind === 'branch') {
        const value = json(await this.request(endpoint + '/branches/' + encodeURIComponent(ref), '{name,sha:.commit.sha}'),
          z.object({ name: branchRef, sha: shaRef }));
        if (value.name !== ref) throw new Error(contextChanged);
        headSha = value.sha; branch = value.name;
      } else if (kind === 'commit') {
        const value = json(await this.request(endpoint + '/commits/' + ref, '{sha}'), z.object({ sha: shaRef }));
        if (value.sha !== ref) throw new Error(contextChanged);
        headSha = value.sha;
      } else if (kind === 'pull') {
        const value = json(await this.request(endpoint + '/pulls/' + ref,
          '{number,sha:.head.sha,branch:.head.ref,headRepositoryId:.head.repo.id,baseRepositoryId:.base.repo.id}'),
          z.object({ number: positive, sha: shaRef, branch: branchRef, headRepositoryId: positive.nullable(), baseRepositoryId: positive }));
        if (String(value.number) !== ref || value.baseRepositoryId !== binding.repositoryId) throw new Error(contextChanged);
        headSha = value.sha;
        if (value.headRepositoryId === binding.repositoryId) branch = value.branch;
      } else {
        const value = json(await this.request(endpoint + '/issues/' + ref, '{number,isPull:(.pull_request != null)}'),
          z.object({ number: positive, isPull: z.boolean() }));
        if (String(value.number) !== ref || value.isPull) throw new Error(contextChanged);
      }
      await this.assertAccount(binding.accountId);
      return { ...binding, kind, ref, ...(headSha ? { headSha } : {}), ...(branch ? { branch } : {}), verifiedAt: Date.now() };
    });
  }
  /** On-demand diagnostics for one exact run. Log output stays in the local UI, never in a prompt. */
  runDiagnostics(input: string, accountId: number, repositoryId: number | undefined, runId: string, includeLog: boolean): Promise<GitHubRunDiagnostics> {
    return this.serial(async () => {
      if (!/^[1-9]\d{0,19}$/.test(runId)) throw new Error('Invalid GitHub Actions run ID.');
      const { url } = parseGitHubRepository(input);
      const endpoint = 'repos/' + url.slice('https://github.com/'.length);
      await this.assertAccount(accountId);
      const repository = choice(json(await this.request(endpoint, repoFields), repoSchema));
      if (repository.url.toLowerCase() !== url.toLowerCase() || (repositoryId !== undefined && repository.id !== repositoryId))
        throw new Error('GitHub repository identity changed. Refresh and select the repository again.');
      const run = json(await this.request(endpoint + '/actions/runs/' + runId, '{status,conclusion}'), z.object({ status: z.string(), conclusion: z.string().nullable() }));
      const jobs = json(await this.request(endpoint + '/actions/runs/' + runId + '/jobs?per_page=50&filter=latest',
        '{total_count,jobs:[.jobs[]|{id,name,status,conclusion,failedSteps:[.steps[]?|select(.conclusion=="failure" or .conclusion=="timed_out")|.name]}]}'),
        z.object({ total_count: z.number().int().nonnegative(), jobs: z.array(z.object({ id: positive, name: z.string().max(1000), status: z.string(), conclusion: z.string().nullable(), failedSteps: z.array(z.string().max(1000)).max(1000) })).max(50) }));
      let failedLog: string | null = null;
      if (includeLog && run.status === 'completed' && run.conclusion !== 'success') {
        try {
          const result = await this.runner(['run', 'view', runId, '--repo', 'github.com/' + repository.name, '--log-failed']);
          if (result.code === 0) failedLog = result.stdout.slice(-64_000);
        } catch { /* Oversized or unavailable logs stay unavailable; GitHub browser link remains. */ }
      }
      await this.assertAccount(accountId);
      return { ...run, jobs: jobs.jobs, moreJobs: jobs.total_count > jobs.jobs.length, failedLog };
    });
  }
  /** Read only the exact run in the repository selected by this account. */
  inspectRun(input: string, binding: GitHubCliBinding, runId: string, runAttempt?: number): Promise<{ status: string; conclusion: string | null; runAttempt?: number }> {
    return this.serial(async () => {
      if (!/^[1-9]\d{0,19}$/.test(runId)) throw new Error('Invalid GitHub Actions run ID.');
      const { url } = parseGitHubRepository(input);
      const endpoint = 'repos/' + url.slice('https://github.com/'.length);
      await this.assertAccount(binding.accountId);
      const repository = choice(json(await this.request(endpoint, repoFields), repoSchema));
      if (repository.id !== binding.repositoryId || repository.url.toLowerCase() !== url.toLowerCase())
        throw new Error('GitHub repository identity changed. Refresh and select the repository again.');
      if (runAttempt !== undefined && (!Number.isSafeInteger(runAttempt) || runAttempt < 1)) throw new Error('Invalid GitHub Actions run ID.');
      const data = json(await this.request(endpoint + '/actions/runs/' + runId + (runAttempt === undefined ? '' : '/attempts/' + runAttempt), '{status,conclusion,runAttempt:.run_attempt}'), z.object({ status: z.string(), conclusion: z.string().nullable(), runAttempt: positive.optional() }));
      await this.assertAccount(binding.accountId);
      if (runAttempt !== undefined && data.runAttempt !== runAttempt) throw new Error('GitHub workflow action is no longer available. Refresh and try again.');
      return data;
    });
  }
  async switchAccount(login: string): Promise<GitHubCliStatus> {
    return this.serial(async () => {
      if (this.attempt?.state === 'pending') throw new Error('Finish or cancel the current GitHub sign-in first.');
      const saved = await this.status();
      if (!saved.accounts.some(row => row.login.toLowerCase() === login.toLowerCase())) throw new Error('Select an existing GitHub CLI account.');
      this.attempt = null; // Never return a cached login result after changing the active account.
      ++this.revision;
      const result = await this.runner(['auth', 'switch', '--hostname', host, '--user', loginName.parse(login)]);
      if (result.code !== 0) throw new Error('Could not switch GitHub CLI accounts. Refresh and try again.');
      const status = await this.status();
      if (status.state !== 'ready' || status.account.login.toLowerCase() !== login.toLowerCase())
        throw new Error('Could not switch GitHub CLI accounts. Refresh and try again.');
      return status;
    });
  }
  async logout(login: string): Promise<GitHubCliStatus> {
    return this.serial(async () => {
      if (this.attempt?.state === 'pending') throw new Error('Finish or cancel the current GitHub sign-in first.');
      const saved = await this.status();
      if (!saved.accounts.some(row => row.login.toLowerCase() === login.toLowerCase())) throw new Error('Select an existing GitHub CLI account.');
      this.attempt = null; // Never return a cached login result after changing the active account.
      ++this.revision;
      const result = await this.runner(['auth', 'logout', '--hostname', host, '--user', loginName.parse(login)]);
      if (result.code !== 0) throw new Error('Could not sign out of GitHub CLI. Refresh and try again.');
      const status = await this.status();
      if (status.accounts.some(row => row.login.toLowerCase() === login.toLowerCase()) ||
          (status.state === 'ready' && status.account.login.toLowerCase() === login.toLowerCase()))
        throw new Error('Could not sign out of GitHub CLI. Refresh and try again.');
      return status;
    });
  }
  startLogin(): Promise<GitHubCliLogin> {
    const cancellation = this.loginCancellation;
    // Closing the window or quitting can cancel a sign-in still queued behind a read.
    return this.serial(async () => cancellation === this.loginCancellation ? this.beginLogin() : { state: 'failed' });
  }
  private beginLogin(): GitHubCliLogin {
    if (this.attempt?.state === 'pending') return { state: 'pending', attemptId: this.attempt.id, userCode: this.attempt.code };
    const attempt: Attempt = { id: randomUUID(), code: null, state: 'pending', tail: '' };
    this.attempt = attempt;
    ++this.revision;
    const finish = (success: boolean) => {
      if (attempt.state !== 'pending') return;
      ++this.revision;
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
    if (!id) ++this.loginCancellation;
    const attempt = this.attempt;
    if (!attempt || (id && id !== attempt.id)) return;
    this.attempt = null;
    clearTimeout(attempt.timeout);
    attempt.code = null; attempt.tail = '';
    if (attempt.state === 'pending') { ++this.revision; attempt.state = 'failed'; attempt.process?.cancel(); }
  }
}
export const githubCli = new GitHubCliService();
