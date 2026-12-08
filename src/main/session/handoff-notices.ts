import type { Handoff } from '../../shared/session.js';

/** Stable framing for machine-generated saved-state notices, including legacy files. */
export const HANDOFF_NOTICE_HEADERS = {
  plan: '\n\nSaved task plan at handoff (reported progress, not verification evidence):\n',
  requests: '\n\nSteps still waiting for the person (handed over with ask_user_to_run; they run them, not you):\n',
  schedule: '\n\nCOS scheduled user message at handoff (not an assistant message):\n',
  github: '\n\nSaved GitHub project context at handoff (verify live state before acting):\n',
  authored: '\n\nRecorded authored requests not quoted verbatim in the brief (earlier requests may have been superseded; use history_read for exact text):\n'
} as const;

export const EMERGENCY_HANDOFF_HEADER = 'EMERGENCY RECOVERY — reconstructed from the local CoS recording';
export const AUTHORED_NOTICE_END = '\nEnd of recorded authored requests.';
export const REPLAY_NOTICE_END = '\n\nInspect current state and history_read before repeating mutations.';
export const REPLAY_NOTICE_HEADER = '\n\nLATER RECORDED WORK';
export const NOTICE_CLIPPED = '\n[Saved-state notice clipped; check the current session state before acting.]';
const PLAN_END = '\nContinue the unfinished work using this plan and the brief. Report progress with update_plan.';
const REQUESTS_END = '\nDo not assume their results. Check them with user_request_status before relying on them.';
const SCHEDULE_END = '\nThis schedule will be deleted by CoS only after Compact & Resume commits to the next chat. It is context, not permission to resend or recreate it. Ask the user before scheduling it again.';
const GITHUB_WATCH_LINE = 'Existing active GitHub completion watches remain attached to this CoS session after compaction. Do not recreate or redispatch them. Check prompt_watch action=list and verify current branch, PR, commit and CI state.';

/**
 * Older files lack the exact brief boundary. Recognize only complete generated trailers
 * at the end of the text, working backwards. A mere heading inside the model's brief
 * (including a previous emergency packet) is not a boundary.
 */
function legacyBriefEnd(text: string): number {
  let end = text.length;
  for (;;) {
    const prefix = text.slice(0, end);
    const clipped = prefix.endsWith(NOTICE_CLIPPED);
    const candidates = [
      { head: HANDOFF_NOTICE_HEADERS.authored, matches: (body: string) =>
        /^\[seq \d+ \| user_message\]/.test(body) && body.endsWith(AUTHORED_NOTICE_END) },
      { head: REPLAY_NOTICE_HEADER, matches: (body: string) =>
        /^ \(after saved handoff [0-9a-z-]+;/.test(body) && (clipped || body.endsWith(REPLAY_NOTICE_END)) },
      { head: HANDOFF_NOTICE_HEADERS.github, matches: (body: string) =>
        /^https:\/\/github\.com\/[^\n]+\n/.test(body) &&
        (clipped || body.includes(GITHUB_WATCH_LINE) &&
          /^(?:\n- [^\n]+ \(active at handoff\))*(?:\n- and \d+ more; check prompt_watch action=list\.)?\n?$/.test(body.slice(body.lastIndexOf(GITHUB_WATCH_LINE) + GITHUB_WATCH_LINE.length))) },
      { head: HANDOFF_NOTICE_HEADERS.schedule, matches: (body: string) =>
        /^Status: (?:active|paused)\nRepeat: /.test(body) && body.endsWith(SCHEDULE_END) },
      { head: HANDOFF_NOTICE_HEADERS.requests, matches: (body: string) =>
        (/^- ur_[a-z0-9]+: /.test(body) && (clipped || body.endsWith(REQUESTS_END))) ||
        (body.startsWith(REQUESTS_END.slice(1) + '\n') && (clipped || body.endsWith(REQUESTS_END))) },
      { head: HANDOFF_NOTICE_HEADERS.plan, matches: (body: string) =>
        /(?:^|\n)1\. \[(?:pending|in_progress|completed)\] /.test(body) &&
        (clipped || body.endsWith(PLAN_END)) }
    ];
    const match = candidates.map(candidate => ({ candidate, start: prefix.lastIndexOf(candidate.head) }))
      .filter(({ candidate, start }) => start >= 0 && candidate.matches(prefix.slice(start + candidate.head.length)))
      // The last matching header owns this trailing block.
      .sort((a, b) => b.start - a.start)[0];
    if (!match) return end;
    end = match.start;
  }
}

/** Use exact metadata for new handoffs; legacy inference is necessarily best effort. */
export function handoffBriefText(handoff: Handoff): string {
  const end = handoff.briefChars ?? legacyBriefEnd(handoff.text);
  return handoff.text.slice(0, end).trim();
}
