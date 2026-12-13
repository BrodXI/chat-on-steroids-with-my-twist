/**
 * Model-created interval prompts and GitHub Actions completion watches.
 *
 * All automatic messages use the existing scheduled browser outbox, not a second Send
 * implementation. Pending occurrences have deterministic IDs and are saved before enqueue,
 * so a crash or an ambiguous enqueue result never invents a second user message.
 * Watching runs only while CoS is running; the next tick catches up after restart.
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { readDurable, writeDurableNow } from './durable.js';
import { MAX_CHATGPT_MESSAGE_CHARS } from '../shared/user-prompt.js';

const execFileAsync = promisify(execFile);
const STORE = 'prompt-watches';
const MAX_WATCHES = 100;
const MAX_PER_CHAT = 12;
const MIN_MINUTES = 1;
const MAX_MINUTES = 24 * 60;
const minute = 60_000;
const time = z.number().int().nonnegative();
const identifier = z.string().uuid();
const common = {
  id: identifier, sessionId: z.string().min(8).max(64), createdAt: time,
  active: z.boolean(), prompt: z.string().trim().min(1).max(4000),
  lastInputId: identifier.optional(), pendingDueAt: time.optional()
};
const completionOutcome = z.enum(['success', 'failure', 'cancelled', 'unknown']);
const intervalSchema = z.object({ ...common,
  kind: z.literal('interval'), everyMinutes: z.number().int().min(MIN_MINUTES).max(MAX_MINUTES),
  nextDueAt: time
}).strict();
const nativeWatchScope = z.object({ projectId: identifier, accountId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), repositoryId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), provider: z.literal('cli').optional(), urlOnly: z.literal(true).optional(), legacyCliFallback: z.literal(true).optional() }).strict()
  .refine(scope => !scope.legacyCliFallback || (scope.provider === 'cli' && !scope.urlOnly), 'Invalid legacy CLI watch scope');
export type NativeGitHubWatchScope = z.infer<typeof nativeWatchScope>;
const githubSchema = z.object({ ...common,
  native: nativeWatchScope.optional(),
  kind: z.literal('github_run'), url: z.string().url().max(260), repo: z.string().max(130),
  runId: z.string().regex(/^[1-9]\d{0,19}$/), runAttempt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), pollMinutes: z.number().int().min(MIN_MINUTES).max(60),
  nextDueAt: time, outcome: z.enum(['success', 'failure', 'cancelled', 'timed_out', 'action_required', 'neutral', 'skipped', 'stale', 'other']).optional(),
  lastError: z.enum(['unavailable']).optional()
}).strict();
const localProcessSchema = z.object({ ...common,
  kind: z.literal('exec_process'), processId: z.number().int().positive(), incarnation: z.number().int().positive(),
  nextDueAt: time, outcome: completionOutcome.optional(), exitCode: z.number().int().nullable().optional()
}).strict();
const signalSchema = z.object({ ...common,
  kind: z.literal('signal'), label: z.string().trim().min(1).max(120), nextDueAt: time,
  outcome: completionOutcome.optional()
}).strict();
const reportKeys = z.array(z.string().regex(/^[0-9a-f]{32}$/)).max(512);
const workerReportsSchema = z.object({ ...common,
  kind: z.literal('worker_reports'), familyId: identifier, nextDueAt: time,
  seen: reportKeys, pendingKeys: reportKeys.optional(), lastKeys: reportKeys.optional()
}).strict();
const watchSchema = z.discriminatedUnion('kind', [intervalSchema, githubSchema, localProcessSchema, signalSchema, workerReportsSchema]);
const storeSchema = z.object({ version: z.literal(1), watches: z.array(watchSchema).max(MAX_WATCHES) }).strict();
export type PromptWatch = z.infer<typeof watchSchema>;

export interface WatchInputSnapshot {
  id: string;
  state: 'queued' | 'browser' | 'tool' | 'sent' | 'cancelled' | 'failed' | 'decision';
  deliveryProof?: 'sent' | 'not_sent' | 'unconfirmed' | 'pending';
  deliveredAt?: number;
  sendAuthorizedAt?: number;
  scheduled?: { scheduleId: string; dueAt: number; late: boolean; completionWatch?: true; workerReports?: true };
}

export type GitHubWatchStatus = { status: 'queued' | 'in_progress' | 'completed'; conclusion: string | null; runAttempt?: number };

export interface WatchDeps {
  session(id: string): Promise<{ id: string; conversationId: string | null; activeTurnId: string | null } | null>;
  enqueue(input: { id: string; sessionId: string; text: string; mode: 'auto' | 'after-turn'; dueAt: number;
    model: null; reasoningEffort: null; scheduled: { scheduleId: string; dueAt: number; late: boolean; completionWatch?: true; workerReports?: true; githubWatch?: { url: string; scope: NativeGitHubWatchScope; runAttempt?: number } } },
    options?: { notify?: boolean }): Promise<unknown>;
  inputs(): Promise<WatchInputSnapshot[]>;
  promoteCompletion?(inputId: string, sessionId: string, watchId: string): Promise<boolean>;
  inspectGithub(url: string, sessionId?: string, native?: NativeGitHubWatchScope, runAttempt?: number): Promise<GitHubWatchStatus>;
  workerReports?(conversationId: string, familyId: string): string[] | null;
  inspectExecProcess?(processId: number, incarnation: number):
    { state: 'running' } | { state: 'completed'; exitCode: number | null } | { state: 'lost' };
  log(line: string): void;
  changed?(): void;
}
let wake: (() => void) | null = null;
/** Event producers wake the runner immediately; its regular timer remains restart protection. */
export function setPromptWatchWake(notify: (() => void) | null): void { wake = notify; }
function wakeRunner(): void { try { wake?.(); } catch { /* persisted record remains available to the timer */ } }

let chain: Promise<unknown> = Promise.resolve();
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = chain.then(task);
  chain = next.catch(() => undefined);
  return next;
}

async function load(): Promise<PromptWatch[]> {
  const stored = await readDurable(STORE, { strict: true });
  if (stored === null) return [];
  const parsed = storeSchema.safeParse(stored);
  if (!parsed.success) throw new Error('Prompt watches state is invalid or belongs to a newer CoS version. No watches were changed.');
  return parsed.data.watches;
}
const save = (watches: PromptWatch[]) => writeDurableNow(STORE, { version: 1, watches });

/** Never accept a URL with a token, redirect host, arbitrary API path or shell metacharacters. */
export function githubRunTarget(raw: string): { url: string; repo: string; runId: string } | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password ||
        url.port || url.search || url.hash) return null;
    const found = /^\/([A-Za-z0-9_.-]{1,60})\/([A-Za-z0-9_.-]{1,70})\/actions\/runs\/([1-9]\d{0,19})\/?$/.exec(url.pathname);
    if (!found || found[1] === '.' || found[2] === '.') return null;
    return { url: `https://github.com/${found[1]}/${found[2]}/actions/runs/${found[3]}`,
      repo: `${found[1]}/${found[2]}`, runId: found[3]! };
  } catch { return null; }
}

/** A session may be rebound to another conversation, but never silently to another repository. */
async function githubWatchProject(sessionId: string, raw: string) {
  const { getSession } = await import('./session/store.js');
  const { getProject } = await import('./projects.js');
  const session = await getSession(sessionId);
  const project = session?.projectId ? await getProject(session.projectId) : null;
  if (!project?.githubOnly) return undefined;
  const target = githubRunTarget(raw);
  if (project.ungrouped || !target || project.github?.toLowerCase() !== ('https://github.com/' + target.repo).toLowerCase())
    throw new Error('Native GitHub watches must belong to the connected repository.');
  return project;
}

type WatchBinding = Pick<NativeGitHubWatchScope, 'accountId' | 'repositoryId'>;
function sameBinding(left: WatchBinding, right: WatchBinding): boolean {
  return left.accountId === right.accountId && left.repositoryId === right.repositoryId;
}

/** Capture verified authority at registration, including older URL-only projects. */
export async function nativeGitHubWatchScope(sessionId: string, raw: string): Promise<NativeGitHubWatchScope | undefined> {
  const project = await githubWatchProject(sessionId, raw);
  if (!project) return undefined;
  if (project.githubCli)
    return { projectId: project.id, ...project.githubCli, provider: 'cli' };
  if (project.githubNative) {
    const pinned = { projectId: project.id, accountId: project.githubNative.accountId, repositoryId: project.githubNative.repositoryId };
    const { nativeGitHubStatus } = await import('./github-native.js');
    // Only genuinely absent credentials permit a new registration through CLI.
    // An existing, invalid, expired or mismatched native credential is not a fallback signal.
    if (await nativeGitHubStatus(true) !== null) return pinned;
    const { githubCli } = await import('./github-cli.js');
    const status = await githubCli.status();
    if (status.state !== 'ready' || status.account.accountId !== pinned.accountId)
      throw new Error('GitHub CLI account does not match the legacy repository binding.');
    const verified = await githubCli.verifyRepository(project.github!, pinned.accountId);
    if (!sameBinding(verified.binding, pinned))
      throw new Error('GitHub CLI repository does not match the legacy repository binding.');
    // Native authentication may have been restored while checking the CLI account.
    if (await nativeGitHubStatus(true) !== null)
      throw new Error('GitHub native connection changed. Register the watch again.');
    return { ...pinned, provider: 'cli', legacyCliFallback: true };
  }
  const { githubCli } = await import('./github-cli.js');
  const status = await githubCli.status();
  if (status.state !== 'ready') throw new Error('GitHub CLI account unavailable.');
  const verified = await githubCli.verifyRepository(project.github!, status.account.accountId);
  return { projectId: project.id, ...verified.binding, provider: 'cli', urlOnly: true };
}

/** Saved scopes are immutable. An old unscoped record cannot inherit a new account binding. */
async function resolveSavedWatchScope(sessionId: string, raw: string, saved?: NativeGitHubWatchScope): Promise<NativeGitHubWatchScope | undefined> {
  const project = await githubWatchProject(sessionId, raw);
  if (!saved) {
    if (project?.githubCli || project?.githubNative) throw new Error('Legacy GitHub watch is not bound to this account. Recreate the watch explicitly.');
    return undefined;
  }
  if (!project || project.id !== saved.projectId) throw new Error('Native GitHub watch authority changed.');
  // A fallback is a separate immutable CLI scope, not a native watch migration.
  // Once explicitly linked through CLI, that current binding takes precedence.
  if (saved.legacyCliFallback) {
    if (saved.provider !== 'cli' || saved.urlOnly) throw new Error('Invalid legacy CLI watch scope.');
    const binding = project.githubCli ?? project.githubNative;
    if (!binding || !sameBinding(binding, saved)) throw new Error('Native GitHub watch authority changed.');
    return saved;
  }
  const binding = saved.provider === 'cli' ? project.githubCli : project.githubNative;
  if (binding ? !sameBinding(binding, saved) : !(saved.provider === 'cli' && saved.urlOnly && !project.githubNative))
    throw new Error('Native GitHub watch authority changed.');
  return saved;
}

/** Check scope and live credential/repository authority before a delayed browser send. */
export async function assertGitHubWatchAuthority(raw: string, sessionId: string, scope: NativeGitHubWatchScope, runAttempt?: number): Promise<() => Promise<boolean>> {
  const { githubCli } = await import('./github-cli.js');
  const revision = scope.provider === 'cli' ? githubCli.authorityRevision : undefined;
  await inspectGithubRun(raw, sessionId, scope, runAttempt);
  // No further network work under the input lock. Recheck the live catalog and
  // app-controlled account generation at the final local custody boundary.
  const stillCurrent = async () => {
    try { await resolveSavedWatchScope(sessionId, raw, scope); }
    catch { return false; }
    return revision === undefined || githubCli.authorityRevision === revision;
  };
  if (!await stillCurrent()) throw new Error('Native GitHub watch authority changed.');
  return stillCurrent;
}

/** Native watches use the saved account/repository and never fall back to another credential. Legacy watches retain gh support. */
export async function inspectGithubRun(raw: string, sessionId?: string, native?: NativeGitHubWatchScope, runAttempt?: number): Promise<GitHubWatchStatus> {
  const target = githubRunTarget(raw);
  if (!target) throw new Error('Invalid GitHub Actions run URL');
  if (native && !sessionId) throw new Error('Native GitHub watch requires its owning session.');
  if (runAttempt !== undefined && (!Number.isSafeInteger(runAttempt) || runAttempt < 1)) throw new Error('Invalid GitHub workflow attempt.');
  const current = sessionId ? await resolveSavedWatchScope(sessionId, raw, native) : undefined;
  let data: { status?: unknown; conclusion?: unknown; runAttempt?: unknown; run_attempt?: unknown };
  if (current?.provider === 'cli') {
    const { githubCli } = await import('./github-cli.js');
    data = runAttempt === undefined
      ? await githubCli.inspectRun('https://github.com/' + target.repo, current, target.runId)
      : await githubCli.inspectRun('https://github.com/' + target.repo, current, target.runId, runAttempt);
  } else if (current) {
    const { nativeGitHubRepository } = await import('./github-native.js');
    const repository = await nativeGitHubRepository('https://github.com/' + target.repo, { ...current, write: false, actions: false });
    data = await repository.get('/actions/runs/' + target.runId + (runAttempt === undefined ? '' : '/attempts/' + runAttempt),
      z.object({ status: z.string(), conclusion: z.string().nullable(), run_attempt: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }));
  } else {
    const { githubCliEnvironment } = await import('./github-cli.js');
    const { ghExecutable } = await import('./github-cli-executable.js');
    const executable = ghExecutable();
    if (!executable) throw new Error('GitHub CLI is not installed.');
    const { stdout } = await execFileAsync(executable, ['run', 'view', target.runId, '--repo', 'github.com/' + target.repo,
      '--json', 'status,conclusion'], { env: githubCliEnvironment(), timeout: 15_000, maxBuffer: 16_384, windowsHide: true });
    data = JSON.parse(stdout) as { status?: unknown; conclusion?: unknown };
  }
  if (!['queued', 'in_progress', 'completed', 'waiting', 'pending', 'requested'].includes(String(data.status)))
    throw new Error('GitHub run status unavailable');
  const observedAttempt = data.runAttempt ?? data.run_attempt;
  const attempt = typeof observedAttempt === 'number' && Number.isSafeInteger(observedAttempt) && observedAttempt > 0 ? observedAttempt : undefined;
  if (runAttempt !== undefined && attempt !== runAttempt) throw new Error('GitHub workflow attempt identity changed.');
  return { status: data.status === 'completed' ? 'completed' : data.status === 'in_progress' ? 'in_progress' : 'queued',
    conclusion: typeof data.conclusion === 'string' ? data.conclusion : null,
    ...(attempt !== undefined ? { runAttempt: attempt } : {}) };
}

function inputId(watch: PromptWatch, dueAt: number): string {
  const hash = createHash('sha256').update(`prompt-watch:${watch.id}:${dueAt}`).digest('hex');
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-${((parseInt(hash[16]!, 16) & 3) | 8).toString(16)}${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
/** Atomic read for outbox startup migration. Do not acquire the watch runner's
 * lock: it may already be waiting for outbox admission. Only known one-shot
 * occurrence IDs are promoted, not arbitrary scheduled rows or old failures. */
export async function pendingCompletionOccurrences(): Promise<Map<string, { sessionId: string; watchId: string }>> {
  const result = new Map<string, { sessionId: string; watchId: string }>();
  for (const watch of await load()) {
    if (watch.kind === 'interval' || watch.kind === 'worker_reports') continue;
    const id = watch.lastInputId ?? (watch.pendingDueAt !== undefined ? inputId(watch, watch.pendingDueAt) : undefined);
    if (id) result.set(id, { sessionId: watch.sessionId, watchId: watch.id });
  }
  return result;
}
/** Atomic read, never the watch lock: the outbox may be enqueued while the watch
 * runner owns its serial transaction. Missing/cancelled occurrences and consumed
 * reports cannot authorize Send; unavailable ownership holds rather than guesses. */
export async function workerReportOccurrenceState(sessionId: string, conversationId: string, watchId: string, id: string,
  readKeys?: (conversationId: string, familyId: string) => string[] | null): Promise<'eligible' | 'stale' | 'hold'> {
  try {
    const watch = (await load()).find(row => row.id === watchId && row.sessionId === sessionId);
    if (!watch || watch.kind !== 'worker_reports' || !watch.active) return 'stale';
    const keys = watch.pendingDueAt !== undefined && inputId(watch, watch.pendingDueAt) === id
      ? watch.pendingKeys : watch.lastInputId === id ? watch.lastKeys : undefined;
    if (!keys?.length) return 'stale';
    const read = readKeys ?? (await import('./agents.js')).workerReportWakeKeys;
    const pending = read(conversationId, watch.familyId);
    if (pending === null) return 'hold';
    return keys.some(key => pending.includes(key)) ? 'eligible' : 'stale';
  } catch { return 'hold'; }
}

function blocking(input: WatchInputSnapshot | undefined): boolean {
  if (!input) return false;
  return ['queued', 'browser', 'tool'].includes(input.state) || input.deliveryProof === 'unconfirmed' ||
    (input.deliveryProof === 'pending' && !['queued', 'browser', 'tool'].includes(input.state)) ||
    (input.sendAuthorizedAt !== undefined && input.deliveredAt === undefined && input.deliveryProof !== 'not_sent');
}

export type PromptWatchSpec = { kind: 'interval'; prompt: string; everyMinutes: number } |
  { kind: 'github_run'; prompt: string; url: string; pollMinutes: number; native?: NativeGitHubWatchScope; runAttempt?: number } |
  { kind: 'exec_process'; prompt: string; processId: number; incarnation: number } |
  { kind: 'signal'; prompt: string; label: string } |
  { kind: 'worker_reports'; prompt: string; familyId: string };

export function createPromptWatch(sessionId: string, spec: PromptWatchSpec, now = Date.now()): Promise<PromptWatch> {
  return serial(async () => {
    let watches = await load();
    const basic = { id: randomUUID(), sessionId, createdAt: now, active: true, prompt: spec.prompt.trim() };
    const target = spec.kind === 'github_run' ? githubRunTarget(spec.url) : null;
    if (spec.kind === 'github_run' && !target) throw new Error('Give a GitHub Actions run URL such as https://github.com/owner/repo/actions/runs/12345');
    const input = spec.kind === 'interval' ? { ...basic, kind: 'interval' as const,
      everyMinutes: spec.everyMinutes, nextDueAt: now + spec.everyMinutes * minute } :
      spec.kind === 'github_run' ? { ...basic, kind: 'github_run' as const, ...target!, pollMinutes: spec.pollMinutes, nextDueAt: now, ...(spec.native ? { native: spec.native } : {}), ...(spec.runAttempt !== undefined ? { runAttempt: spec.runAttempt } : {}) } :
      spec.kind === 'exec_process' ? { ...basic, kind: 'exec_process' as const,
        processId: spec.processId, incarnation: spec.incarnation, nextDueAt: now } :
        spec.kind === 'worker_reports' ? { ...basic, kind: 'worker_reports' as const,
          familyId: spec.familyId, seen: [], nextDueAt: now } :
        { ...basic, kind: 'signal' as const, label: spec.label, nextDueAt: now };
    const watch = watchSchema.parse(input);
    const duplicate = watches.find(row => {
      if (row.sessionId !== sessionId || row.kind !== watch.kind) return false;
      if (row.kind === 'github_run' && watch.kind === 'github_run') {
        const sameIdentity = !!row.native && !!watch.native &&
          row.native.projectId === watch.native.projectId && sameBinding(row.native, watch.native);
        // A verified run attempt identifies the event independently of which credential
        // observed it. Return the original watch unchanged, including its saved provider.
        // A reconnect cannot silently migrate an old watch to another credential.
        if (sameIdentity && row.runAttempt !== undefined && watch.runAttempt !== undefined)
          return row.runId === watch.runId && row.runAttempt === watch.runAttempt;
        // Older records without verified attempt identity retain their original
        // provider-specific matching; do not guess which attempt they represent.
        const sameScope = !row.native && !watch.native || sameIdentity && row.native?.provider === watch.native?.provider;
        return sameScope && row.url.toLowerCase() === watch.url.toLowerCase() && row.active && row.prompt === watch.prompt;
      }
      if (row.kind === 'worker_reports' && watch.kind === 'worker_reports')
        return row.active && row.familyId === watch.familyId;
      if (!row.active || row.prompt !== watch.prompt) return false;
      return row.kind === 'interval' && watch.kind === 'interval' ? row.everyMinutes === watch.everyMinutes :
        row.kind === 'exec_process' && watch.kind === 'exec_process' ? row.processId === watch.processId && row.incarnation === watch.incarnation :
        row.kind === 'signal' && watch.kind === 'signal' && row.label === watch.label;
    });
    if (duplicate) return duplicate;
    // Completed one-shot watches are historical records, not permanent capacity claims.
    // Keep the most recent results while guaranteeing old history cannot block new work.
    if (watches.length >= MAX_WATCHES) {
      const retired = watches.filter(row => !row.active)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const remove = new Set(retired.slice(0, watches.length - MAX_WATCHES + 1).map(row => row.id));
      watches = watches.filter(row => !remove.has(row.id));
    }
    if (watches.length >= MAX_WATCHES) throw new Error('Too many prompt watches. Cancel one first.');
    if (watches.filter(row => row.sessionId === sessionId && row.active).length >= MAX_PER_CHAT)
      throw new Error('This chat already has too many active prompt watches.');
    await save([...watches, watch]);
    return watch;
  });
}

/** Authenticated local callbacks can mark a named event complete, without sending into a chat. */
export function completePromptWatch(sessionId: string, id: string, result: z.infer<typeof completionOutcome>,
  now = Date.now()): Promise<'queued' | 'already_completed' | 'not_found'> {
  return serial(async () => {
    const rows = await load();
    const row = rows.find(item => item.id === id && item.sessionId === sessionId && item.kind === 'signal');
    if (!row || row.kind !== 'signal') return 'not_found';
    if (!row.active || row.pendingDueAt !== undefined) return 'already_completed';
    await save(rows.map(item => item === row ? { ...row, pendingDueAt: now, outcome: result } : item));
    wakeRunner();
    return 'queued';
  });
}

/** A process exit is a local event. Verify the exact incarnation so reused IDs cannot complete old watches. */
export function completeExecProcessWatches(processId: number, incarnation: number, exitCode: number | null,
  now = Date.now()): Promise<number> {
  return serial(async () => {
    const rows = await load();
    const matching = rows.filter(item => item.kind === 'exec_process' && item.active &&
      item.pendingDueAt === undefined && item.processId === processId && item.incarnation === incarnation);
    if (!matching.length) return 0;
    const ids = new Set(matching.map(item => item.id));
    await save(rows.map(item => item.kind === 'exec_process' && ids.has(item.id)
      ? { ...item, pendingDueAt: now,
          outcome: exitCode === 0 ? 'success' as const : 'failure' as const, exitCode }
      : item));
    wakeRunner();
    return matching.length;
  });
}

/** A dashboard/handoff only projects watches with a proven matching account and repository. */
export function githubWatchMatchesBinding(row: PromptWatch, projectId: string, url: string, binding: WatchBinding): boolean {
  return row.kind === 'github_run' && row.native !== undefined && row.native.projectId === projectId &&
    sameBinding(row.native, binding) && ('https://github.com/' + row.repo).toLowerCase() === url.toLowerCase();
}

/** Read-only snapshot for one project's verified dashboard; unscoped legacy records stay in their chat. */
export async function listProjectGitHubWatches(projectId: string, url: string, binding: WatchBinding): Promise<import('../shared/github-cli.js').GitHubProjectWatch[]> {
  const { getSession } = await import('./session/store.js');
  const rows = await serial(load);
  const result: import('../shared/github-cli.js').GitHubProjectWatch[] = [];
  for (const row of rows) {
    if (row.kind !== 'github_run' || !githubWatchMatchesBinding(row, projectId, url, binding)) continue;
    if ((await getSession(row.sessionId))?.projectId !== projectId) continue;
    result.push({ runId: row.runId, sessionId: row.sessionId, active: row.active, nextDueAt: row.nextDueAt,
      outcome: row.outcome ?? null, unavailable: row.lastError === 'unavailable' });
  }
  return result;
}

export function listPromptWatches(sessionId: string): Promise<PromptWatch[]> {
  return serial(async () => (await load()).filter(row => row.sessionId === sessionId));
}

export function cancelPromptWatch(sessionId: string, id: string): Promise<boolean> {
  return serial(async () => {
    const rows = await load();
    const found = rows.find(row => row.id === id && row.sessionId === sessionId);
    if (!found) return false;
    await save(rows.filter(row => row !== found));
    return true;
  });
}

const outcomeLabel = (value: string | null): NonNullable<Extract<PromptWatch, {kind:'github_run'}>['outcome']> =>
  (['success','failure','cancelled','timed_out','action_required','neutral','skipped','stale'].includes(value ?? '')
    ? value : 'other') as NonNullable<Extract<PromptWatch, {kind:'github_run'}>['outcome']>;

type GitHubPoll = { ok: true; result: Awaited<ReturnType<WatchDeps['inspectGithub']>> } | { ok: false };

/** Network work must not hold the watch ledger lock: cancellation and signal completion stay responsive. */
async function pollGitHubWatch(row: PromptWatch, now: number, deps: WatchDeps, inputs: WatchInputSnapshot[]): Promise<GitHubPoll | undefined> {
  if (row.kind !== 'github_run' || !row.active || row.nextDueAt > now) return undefined;
  if (row.lastInputId && blocking(inputs.find(input => input.id === row.lastInputId))) return undefined;
  if (row.pendingDueAt !== undefined &&
      (!row.native || inputs.some(input => input.id === inputId(row, row.pendingDueAt!)))) return undefined;
  let session: Awaited<ReturnType<WatchDeps['session']>>;
  try { session = await deps.session(row.sessionId); } catch { return undefined; }
  if (!session?.conversationId) return undefined;
  try { return { ok: true, result: row.runAttempt === undefined
    ? await deps.inspectGithub(row.url, row.sessionId, row.native)
    : await deps.inspectGithub(row.url, row.sessionId, row.native, row.runAttempt) }; }
  catch { return { ok: false }; }
}

let activePass: Promise<void> | null = null;

/** Coalesce timer/wake calls while one pass is in flight. Re-read each row under the ledger lock. */
export function runDuePromptWatches(now: number, deps: WatchDeps): Promise<void> {
  if (activePass) return activePass;
  const pass = runWatchPass(now, deps);
  activePass = pass;
  const settled = () => { if (activePass === pass) activePass = null; };
  void pass.then(settled, settled);
  return pass;
}

async function runWatchPass(now: number, deps: WatchDeps): Promise<void> {
  const originals = await serial(load);
  let inputs: WatchInputSnapshot[];
  try { inputs = await deps.inputs(); } catch { deps.log('prompt watch: outbox unavailable; retrying'); return; }
  for (const original of originals) {
    if (!original.active) {
      const existing = inputs.find(input => input.id === original.lastInputId);
      // Upgrade only pending, provably unsent old watch occurrences. Never replay
      // completed, cancelled or ambiguous historical deliveries on upgrade.
      if (original.kind !== 'interval' && original.kind !== 'worker_reports' && existing?.state === 'queued' && !existing.scheduled?.completionWatch)
        await deps.promoteCompletion?.(existing.id, original.sessionId, original.id);
      continue;
    }
    const poll = await pollGitHubWatch(original, now, deps, inputs);
    await serial(async () => {
      let rows = await load();
      let row = rows.find(watch => watch.id === original.id);
      if (!row || !row.active) return;
      const replace = async (next: PromptWatch | null) => {
        rows = next ? rows.map(item => item.id === original.id ? next : item) : rows.filter(item => item.id !== original.id);
        await save(rows);
        try { deps.changed?.(); } catch { /* no mutation rollback after durable write */ }
      };
      let session: Awaited<ReturnType<WatchDeps['session']>>;
      try { session = await deps.session(row.sessionId); } catch { return; }
      if (!session) { await replace(null); return; }
      if (!session.conversationId) return;
      if (row.lastInputId && blocking(inputs.find(input => input.id === row!.lastInputId))) return;
      if (row.kind === 'worker_reports') {
        // One durable occurrence per new unread batch. No content is copied from worker
        // reports, and this is an ordinary idle-only scheduled send, not a completion interrupt.
        if (!deps.workerReports || row.nextDueAt > now) return;
        const pending = deps.workerReports(session.conversationId, row.familyId);
        if (pending === null) return;
        const present = new Set(pending);
        const seen = row.seen.filter(key => present.has(key));
        if (row.pendingDueAt === undefined) {
          if (session.activeTurnId) return;
          const fresh = pending.filter(key => !seen.includes(key));
          if (!fresh.length) {
            if (seen.length !== row.seen.length) await replace({ ...row, seen });
            return;
          }
          row = { ...row, seen, pendingKeys: fresh, pendingDueAt: now };
          await replace(row);
        }
        const dueAt = row.pendingDueAt!;
        const keys = row.pendingKeys ?? [];
        const id = inputId(row, dueAt);
        const known = inputs.find(input => input.id === id);
        if (!known) {
          if (!keys.some(key => present.has(key))) {
            await replace({ ...row, seen, pendingDueAt: undefined, pendingKeys: undefined, nextDueAt: now + minute });
            return;
          }
          if (session.activeTurnId) return;
          try {
            await deps.enqueue({ id, sessionId: row.sessionId, text: row.prompt, mode: 'auto',
              dueAt, model: null, reasoningEffort: null, scheduled: {
                scheduleId: row.id, dueAt, late: now - dueAt > 120_000, workerReports: true
              } });
          } catch {
            deps.log('worker report wake: enqueue uncertain; retrying identical occurrence');
            return;
          }
          inputs.push({ id, state: 'queued' });
        }
        await replace({ ...row, seen: [...new Set([...seen, ...keys.filter(key => present.has(key))])],
          pendingDueAt: undefined, pendingKeys: undefined, lastInputId: id, lastKeys: keys, nextDueAt: now + minute });
        return;
      }
      if (row.kind === 'exec_process' && row.pendingDueAt === undefined && deps.inspectExecProcess) {
        const state = deps.inspectExecProcess(row.processId, row.incarnation);
        if (state.state === 'running') return;
        row = { ...row, pendingDueAt: now,
          outcome: state.state === 'completed' ? (state.exitCode === 0 ? 'success' : 'failure') : 'unknown',
          exitCode: state.state === 'completed' ? state.exitCode : null };
        await replace(row);
      }
      if (row.kind === 'signal' && row.pendingDueAt === undefined) return;
      if (row.kind === 'interval' && row.nextDueAt > now && row.pendingDueAt === undefined) return;
      if (row.kind === 'github_run' && row.nextDueAt > now) return;
      if (row.kind === 'github_run' && row.pendingDueAt === undefined) {
        if (!poll) return;
        if (!poll.ok) {
          await replace({ ...row, lastError: 'unavailable', nextDueAt: now + row.pollMinutes * minute });
          deps.log('prompt watch: GitHub status unavailable; retrying later');
          return;
        }
        // Upgrade older scoped watches at their first observed attempt, before
        // persisting any completion. A previously completed unknown attempt stays unknown.
        if (row.native && row.runAttempt === undefined && poll.result.runAttempt !== undefined)
          row = { ...row, runAttempt: poll.result.runAttempt };
        if (poll.result.status !== 'completed') {
          await replace({ ...row, nextDueAt: now + row.pollMinutes * minute, lastError: undefined });
          return;
        }
        row = { ...row, pendingDueAt: now, outcome: outcomeLabel(poll.result.conclusion), lastError: undefined };
        // The completion notification must survive a crash *before* the outbox write.
        await replace(row);
      }
      if (row.kind === 'interval' && row.pendingDueAt === undefined) {
        row = { ...row, pendingDueAt: row.nextDueAt };
        await replace(row);
      }
      const dueAt = row.pendingDueAt!;
      const id = inputId(row, dueAt);
      const known = inputs.find(input => input.id === id);
      if (!known) {
        // A durable completion may outlive an account switch, project move, or restart.
        // Keep the original occurrence, but do not enqueue it under changed authority.
        if (row.kind === 'github_run' && row.native) {
          if (!poll) return;
          if (!poll.ok) {
            await replace({ ...row, lastError: 'unavailable', nextDueAt: now + row.pollMinutes * minute });
            deps.log('prompt watch: saved GitHub completion authority unavailable; retrying later');
            return;
          }
          if (row.lastError) {
            row = { ...row, lastError: undefined };
            await replace(row);
          }
        }
        const text = row.kind === 'interval' ? row.prompt : row.kind === 'github_run' ?
          `GitHub Actions run ${row.url}${row.runAttempt !== undefined ? ' (attempt ' + row.runAttempt + ')' : ''} finished with conclusion: ${row.outcome ?? 'other'}.\n\n${row.prompt}` :
          row.kind === 'exec_process' ?
            `CoS terminal session ${row.processId} ${row.outcome === 'unknown' ? 'is no longer tracked (exit unverified)' : `exited with code ${row.exitCode ?? 'unknown'}`}.\n\n${row.prompt}` :
            `Monitored task "${row.label}" reported ${row.outcome ?? 'unknown'}.\n\n${row.prompt}`;
        if (text.length > MAX_CHATGPT_MESSAGE_CHARS) return;
        try {
          await deps.enqueue({ id, sessionId: row.sessionId, text, mode: row.kind === 'interval' && session.activeTurnId ? 'after-turn' : 'auto',
            dueAt, model: null, reasoningEffort: null, scheduled: { scheduleId: row.id, dueAt, late: now - dueAt > 120_000,
              ...(row.kind !== 'interval' ? { completionWatch: true as const } : {}),
              ...(row.kind === 'github_run' && row.native ? { githubWatch: { url: row.url, scope: row.native, ...(row.runAttempt !== undefined ? { runAttempt: row.runAttempt } : {}) } } : {}) } });
        } catch {
          // An unknown enqueue result may already be persisted. Keep this exact ID and
          // dueAt until the next run can consult the durable outbox again.
          deps.log('prompt watch: enqueue uncertain; retrying identical occurrence');
          return;
        }
        inputs.push({ id, state: 'queued' });
      }
      if (row.kind !== 'interval') {
        if (known?.state === 'queued' && !known.scheduled?.completionWatch)
          await deps.promoteCompletion?.(known.id, row.sessionId, row.id);
        await replace({ ...row, active: false, lastInputId: id, pendingDueAt: undefined });
        deps.log('prompt watch: completion prompt queued');
      } else {
        await replace({ ...row, lastInputId: id, pendingDueAt: undefined,
          nextDueAt: now + row.everyMinutes * minute });
        deps.log('prompt watch: interval prompt queued');
      }
    });
  }
}
