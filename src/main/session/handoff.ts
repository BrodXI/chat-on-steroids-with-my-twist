/**
 * Preparing and publishing a handoff.
 *
 * One store, one writer: the ChatGPT conversation being compacted writes its own brief as
 * its final answer, and this is where that brief is saved. The id is minted here rather
 * than taken from the text — a model that invents its own handoff id can collide with a
 * real one, overwrite it, or hand the next chat an id that resolves to somebody else's
 * brief.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { Handoff } from '../../shared/session.js';
import { listSchedules } from '../scheduled-runs.js';
import { listPromptWatches } from '../prompt-watches.js';
import { getProject } from '../projects.js';
import { githubDevelopmentContextLines, matchingGitHubIdentity } from '../github-development-context.js';
import { continuationMarkerOf, unescapeMarkdown } from '../../shared/session.js';
import { logInfo } from '../logger.js';
import { getSession, readSessionPlan, readSessionUserRequests, saveHandoff, sessionHistoryCursor } from './store.js';
import type { UserRequest } from '../../shared/user-requests.js';
import { destinationContinuationMarker } from './handoff-prompt.js';
import { MAX_CHATGPT_MESSAGE_CHARS, userPromptText } from '../../shared/user-prompt.js';
import type { AgentPlan } from '../../shared/agent-plan.js';
import { buildAuthoredRequestNotice } from './emergency-history.js';
import { EMERGENCY_HANDOFF_HEADER, HANDOFF_NOTICE_HEADERS, NOTICE_CLIPPED } from './handoff-notices.js';

export interface PrepareHandoffInput {
  sessionId: string;
  /** The brief itself. */
  text: string;
  notes?: readonly string[];
  /** Recorded work after an older saved brief, never part of model-authored text. */
  replayNotice?: string;
  /** How the recording looked when the brief was written. Defaults to the session's own counts. */
  sourceEvents?: number;
  sourceTokens?: number;
  /** Reserve the exact replacement message's framing before persisting its brief. */
  continuationToken?: string;
  /** Exact frontend/turn that authored this continuation brief. */
  sourceConversationId?: string | null;
  sourceTurnId?: string | null;
  project?: string | null;
}

/** A public, non-authority id for provenance. The raw continuation token is never persisted here. */
export function handoffContinuationId(token: string | null | undefined): string | null {
  if (!token || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  return createHash('sha256').update(token, 'utf8').digest('base64url');
}

/**
 * New handoffs prove which continuation created them. Legacy handoffs have no such proof and
 * remain readable for compatibility; callers must rely on the older transaction evidence.
 */
export function handoffMatchesContinuation(
  handoff: Handoff,
  token: string,
  sourceConversationId: string,
  sourceTurnId: string | null
): boolean {
  if (handoff.version === undefined && handoff.provenance === undefined) return true;
  if (handoff.version !== 1 || !handoff.provenance) return false;
  const continuationId = handoffContinuationId(token);
  return !!continuationId &&
    handoff.provenance?.continuationId === continuationId &&
    handoff.provenance.sourceConversationId === sourceConversationId &&
    handoff.provenance.sourceTurnId === sourceTurnId;
}

function handoffPlanNotice(plan: AgentPlan | null): string {
  if (!plan?.plan.length) return '';
  const steps = plan.plan.map((step, index) =>
    `${index + 1}. [${step.status}] ${step.step}${step.details ? `\n${step.details}` : ''}`).join('\n');
  return HANDOFF_NOTICE_HEADERS.plan +
    (plan.explanation ? `${plan.explanation}\n` : '') + steps +
    '\nContinue the unfinished work using this plan and the brief. Report progress with update_plan.';
}

/** Steps still waiting for the person (#1695): the next chat must not assume their results. */
export function handoffUserRequestsNotice(requests: readonly UserRequest[]): string {
  const open = requests.filter(request => request.state === 'open');
  if (!open.length) return '';
  return HANDOFF_NOTICE_HEADERS.requests +
    'Do not assume their results. Check them with user_request_status before relying on them.\n' +
    // Bounded, so many open steps cannot crowd out the brief itself; status names every one.
    open.slice(0, 10).map(request => `- ${request.id}: ${request.purpose}\n  Command: ${request.command.length > 300 ? `${request.command.slice(0, 300)}…` : request.command}\n  Folder: ${request.folder}`).join('\n') +
    (open.length > 10 ? `\n- and ${open.length - 10} more` : '') +
    '\nDo not assume their results. Check them with user_request_status before relying on them.';
}

/**
 * The exact ordinary user message typed into the replacement ChatGPT conversation.
 *
 * Keep this beside the stored handoff rather than in bridge.ts: Compact & Resume has two
 * consumers of the same semantic message. The browser command types it into chat B, and Goal
 * reconstructs that chat-facing conversation from the durable session after the local session
 * has been rebound. Sharing one formatter prevents those two model contexts from drifting.
 */
export function resumeBootstrapText(summary: string, token = ''): string {
  const identity = destinationContinuationMarker(token);
  return (
    (identity ? `${identity}\n\n` : '') +
    (summary.startsWith(EMERGENCY_HANDOFF_HEADER)
      ? 'Continuing a Chat On Steroids session after the previous conversation reached its maximum length. CoS reconstructed the recovery packet below from recorded history. Continue the same task.\n\n'
      : 'Continuing a Chat On Steroids session that was compacted. This is the brief the previous chat wrote about its own work; carry on from it rather than starting again.\n\n') +
    summary
  );
}

/** Bound each independent saved-state section so one cannot crowd out the others or the brief. */
function boundNotice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars - NOTICE_CLIPPED.length) + NOTICE_CLIPPED;
}

/** Keep TASK and NEXT / DO NOT when a brief exceeds the replacement message budget. */
function boundBrief(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = '\n\n[… the middle of this brief was longer than the app carries across and was left out …]\n\n';
  if (maxChars <= marker.length) return text.slice(0, Math.max(0, maxChars));
  const room = maxChars - marker.length;
  const headRoom = Math.floor(room * 0.4);
  const head = text.slice(0, headRoom);
  const tail = text.slice(text.length - (room - headRoom));
  const headBreak = head.lastIndexOf('\n');
  const tailBreak = tail.indexOf('\n');
  return (headBreak > headRoom - 400 ? head.slice(0, headBreak) : head) + marker +
    (tailBreak >= 0 && tailBreak < 400 ? tail.slice(tailBreak + 1) : tail);
}

/**
 * Whether a recorded user row is the exact Compact & Resume bootstrap for one stored handoff.
 *
 * ChatGPT's rendered text has historically changed ordinary indentation spaces into NBSP. One
 * Windows/DOM path then surfaced those bytes as the literal mojibake pair `Â ` (U+00C2 U+00A0)
 * in the recorder. That is presentation damage, not authored-content drift. Canonicalise only
 * those known space artifacts plus line endings. An exact comparison precedes the narrow
 * page-readback punctuation escape fallback below; deliberately do not trim/collapse
 * ordinary whitespace or normalize arbitrary Unicode, because this comparison is provenance.
 */
export function resumeBootstrapMatches(recorded: string, summary: string): boolean {
  const canonical = (value: string): string =>
    value.replace(/\u00c2\u00a0/g, ' ').replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');
  const strip = (value: string): string => {
    const prompt = userPromptText(value) ?? value;
    const marker = continuationMarkerOf(prompt);
    const end = marker?.marker.trimEnd().length ?? 0;
    // Decode the marker independently so a marker-only escape does not rewrite literal
    // backslashes in the brief. Keep the original exact two-newline framing requirement.
    return marker?.kind === 'RESUME' && prompt === prompt.trimStart() && prompt.slice(end, end + 2) === '\n\n'
      ? prompt.slice(end + 2) : prompt;
  };
  const expected = canonical(resumeBootstrapText(summary));
  const normalized = canonical(recorded);
  return strip(normalized) === expected || strip(unescapeMarkdown(normalized)) === expected;
}

/**
 * The shortest a brief may be before it is refused, for any session at all.
 *
 * Far below what the brief rules ask for — they target 10,000-30,000 tokens — because this
 * is not a quality bar. It is the line under which a document cannot be a handoff of
 * anything, whatever the session held.
 */
const MIN_BRIEF_CHARS = 200;
/** Above this much recorded context, a session's brief has real work to describe. */
const SUBSTANTIAL_SESSION_TOKENS = 20_000;
/** The floor that applies to those sessions. Still roughly a fortieth of the target. */
const MIN_SUBSTANTIAL_BRIEF_CHARS = 1_000;

/**
 * Why this text cannot be the brief for this session, or null if it can.
 *
 * Nothing downstream checks a brief. The chat that receives one has no way to tell a whole
 * handoff from the first line of one and acts on it either way, which is what makes a
 * truncated capture so much worse than a failed one. On 2026-08-23 a compaction turn was
 * declared finished 28 characters in and the app stored `TASK`, a newline and
 * `Continue implementing ` as the handoff for a session holding 455 events and 318,422
 * tokens; the replacement chat asked its own session for the handoff history, was told the
 * session had no recorded events, and rebuilt the work off the filesystem.
 *
 * The page-side settle window is what stops that happening. This is the floor underneath it,
 * and refusing here is cheap: a refused compaction leaves the user in the chat they were
 * already in, with the reason on screen and the button still there.
 */
export function briefShortfall(text: string, sourceTokens: number): string | null {
  const brief = text.trim();
  if (!brief) return 'ChatGPT answered the compaction request with nothing.';
  if (brief.length < MIN_BRIEF_CHARS) {
    return `ChatGPT wrote only ${brief.length} characters before its compaction turn looked finished, which is too little to continue any session from.`;
  }
  if (sourceTokens >= SUBSTANTIAL_SESSION_TOKENS && brief.length < MIN_SUBSTANTIAL_BRIEF_CHARS) {
    return `The brief is ${brief.length} characters for a session carrying about ${Math.round(sourceTokens / 1000)}k tokens of work, so it cannot be the whole handoff.`;
  }
  return null;
}

/** A fresh, unique handoff id. Never taken from a caller, and never from a model. */
export function newHandoffId(now: Date = new Date()): string {
  return `${now.toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
}

/**
 * Writes one handoff file without publishing it into the session timeline yet.
 *
 * Compact & Resume has a second durable boundary after this file: the continuation WAL
 * transition that says this exact handoff is claimable. Publishing the session `handoff`
 * event here used to cross those boundaries in the wrong order. If the WAL write then
 * failed, `summary.lastHandoffId` already advertised a brief the transaction had rejected,
 * and the retry wrote a second one. The continuation publishes the prepared file only after
 * its semantic state is durable; restart recovery repairs the tiny opposite crash window.
 */
export async function prepareHandoff(input: PrepareHandoffInput): Promise<Handoff> {
  let text = input.text.trim();
  if (!text) throw new Error('A handoff cannot be empty');
  const sourceSeq = await sessionHistoryCursor(input.sessionId);
  const summary = await getSession(input.sessionId);
  if (!summary) throw new Error('That session no longer exists');
  // Freeze the actual saved plan with the brief. A pointer to the removed session
  // tool cannot supply it to the replacement model. Budget this same snapshot once.
  // User-authored CoS scheduled messages are not assistant replies. The next GPT chat
  // must know exactly what was scheduled, even though the schedule is retired on commit.
  const scheduled = (await listSchedules()).find(run => run.sessionId === input.sessionId);
  const scheduleNotice = scheduled
    ? HANDOFF_NOTICE_HEADERS.schedule +
      'Status: ' + (scheduled.paused ? 'paused' : 'active') + '\n' +
      'Repeat: ' + JSON.stringify(scheduled.repeat) + '\n' +
      'Until: ' + (scheduled.until === null ? 'no end date' : new Date(scheduled.until).toISOString()) + '\n' +
      'Message: ' + (scheduled.text.length > 8000 ? scheduled.text.slice(0, 8000) + ' [truncated]' : scheduled.text) + '\n' +
      'This schedule will be deleted by CoS only after Compact & Resume commits to the next chat. ' +
      'It is context, not permission to resend or recreate it. Ask the user before scheduling it again.'
    : '';
  // GitHub context belongs to the durable CoS session, not its replaceable browser conversation.
  // Include an explicit bounded snapshot so a new chat never re-dispatches a running build.
  let githubNotice = '';
  if (summary.projectId) {
    const project = await getProject(summary.projectId);
    if (project?.githubOnly && project.github && !project.ungrouped) {
      const binding = project.githubCli;
      const watches = (await listPromptWatches(input.sessionId)).filter(row =>
        row.kind === 'github_run' && ('https://github.com/' + row.repo).toLowerCase() === project.github!.toLowerCase() &&
        row.native?.projectId === project.id && (binding
          ? matchingGitHubIdentity(binding, row.native) && (row.native.provider === 'cli' || matchingGitHubIdentity(project.githubNative, row.native))
          : (row.native.provider !== 'cli' || row.native.legacyCliFallback === true) && matchingGitHubIdentity(project.githubNative, row.native)));
      const active = watches.filter(row => row.active);
      githubNotice = HANDOFF_NOTICE_HEADERS.github +
        project.github + '\n' +
        (binding ? 'GitHub CLI account ID ' + binding.accountId + ', repository ID ' + binding.repositoryId + '.\n' : '') +
        githubDevelopmentContextLines(binding, project.githubContext).map(line => line + '\n').join('') +
        'Use the native ChatGPT GitHub plugin first; use authenticated gh for remote management only, with the exact repo and verified account. No local clone.\n' +
        'Existing active GitHub completion watches remain attached to this CoS session after compaction. Do not recreate or redispatch them. Check prompt_watch action=list and verify current branch, PR, commit and CI state.\n' +
        active.slice(0, 12).map(row => '- ' + row.id + ': ' + (row.kind === 'github_run' ? row.url : '') + ' (active at handoff)').join('\n') +
        (active.length > 12 ? `\n- and ${active.length - 12} more; check prompt_watch action=list.` : '');
    }
  }
  let planNotice = boundNotice(handoffPlanNotice(await readSessionPlan(input.sessionId)), 14_000) +
    boundNotice(handoffUserRequestsNotice(await readSessionUserRequests(input.sessionId)), 7_000) +
    scheduleNotice + boundNotice(githubNotice, 8_000) + boundNotice(input.replayNotice ?? '', 23_000);
  const frame = resumeBootstrapText(text, input.continuationToken).length - text.length;
  const sourceTokens = input.sourceTokens ?? summary.estimatedTokens;
  const originalShortfall = briefShortfall(text, sourceTokens);
  if (originalShortfall) throw new Error(originalShortfall);
  // The model brief retains its existing full budget. Use spare capacity for an
  // independent record of exact user requirements that it may have paraphrased or missed.
  // The emergency packet already contains this record.
  const spare = MAX_CHATGPT_MESSAGE_CHARS - frame - planNotice.length - text.length;
  if (spare >= 2_000 && !text.startsWith(EMERGENCY_HANDOFF_HEADER)) {
    const authored = await buildAuthoredRequestNotice(input.sessionId, text + (input.replayNotice ?? ''), Math.min(spare, 12_000)).catch(() => '');
    planNotice += authored;
  }
  const room = MAX_CHATGPT_MESSAGE_CHARS - frame - planNotice.length;
  text = boundBrief(text, room);
  // Checked again here, and not only at the bridge route that can word the refusal well,
  // because this is the one function that writes a handoff to disk. A stub that reaches the
  // store is indistinguishable from a real brief for the rest of its life.
  const shortfall = briefShortfall(text, sourceTokens);
  if (shortfall) throw new Error('Saved session state left too little room for the handoff brief.');
  if (resumeBootstrapText(text + planNotice, input.continuationToken).length > MAX_CHATGPT_MESSAGE_CHARS)
    throw new Error('The complete handoff exceeds the browser message limit.');
  const sourceConversationId = input.sourceConversationId === undefined
    ? summary.conversationId
    : input.sourceConversationId;
  const sourceIndex = sourceConversationId ? summary.chatIds.indexOf(sourceConversationId) : -1;
  const handoff: Handoff = {
    version: 1,
    id: newHandoffId(),
    sessionId: input.sessionId,
    createdAt: Date.now(),
    text: text + planNotice,
    briefChars: text.length,
    sourceEvents: input.sourceEvents ?? summary.events,
    ...(sourceSeq !== null ? { sourceSeq } : {}),
    sourceTokens: input.sourceTokens ?? summary.estimatedTokens,
    // The working folder is deliberately not here. It belongs to the durable local session
    // and moves with the session's rebind (see `moveChatWorkspace`), so writing it into the
    // brief as well would be a second, weaker copy of state the commit already carries.
    notes: [...(input.notes ?? []), ...(scheduled ? [`compact-schedule:${scheduled.id}:${scheduled.createdAt}`] : [])],
    provenance: {
      sourceConversationId,
      sourceGeneration: sourceIndex >= 0 ? sourceIndex + 1 : null,
      sourceTurnId: input.sourceTurnId ?? null,
      continuationId: handoffContinuationId(input.continuationToken),
      ...(input.project ? { project: input.project } : {})
    }
  };
  await saveHandoff(handoff);
  logInfo(`handoff ${handoff.id} prepared (${handoff.text.length} characters)`);
  return handoff;
}
