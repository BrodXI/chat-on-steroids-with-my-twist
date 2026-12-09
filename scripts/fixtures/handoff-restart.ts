/** Real Electron process boundaries with an isolated durable profile and synthetic provider.
 * This is deliberately not an authenticated ChatGPT acceptance test. */
import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { defaultConfig, initConfigPath, loadConfig, saveConfig } from '../../src/main/config.js';
import { initSecretsPath, getSecret } from '../../src/main/secrets.js';
import { initDurableStore, readDurable, writeDurableNow, flushDurable } from '../../src/main/durable.js';
import { initSessionStore, createSession, appendEvent, getSession, readHandoff, readSessionPlan,
  updateSessionPlan, writeOverflowText, flushSessions, rebindSession } from '../../src/main/session/store.js';
import { GOAL_OBJECTIVES_STATE, restoreGoalObjectives, setGoalObjectiveNow, goalObjectiveFor,
  type GoalObjectivesSnapshot } from '../../src/main/goal.js';
import { CONTINUATIONS_STATE, CONTINUATION_TTL_MS, type ContinuationSnapshot, openContinuationNow,
  attachSummary, abortContinuationNow, reopenWithHandoffNow, claimContinuationNow,
  beginContinuationDestinationSendNow, dispatchContinuationDestinationSendNow,
  bindContinuationDestinationMessageNow, beginContinuationSourceSendNow,
  recoverContinuationFromRecordedBootstrap, commitContinuationResult, restoreContinuations,
  snapshotContinuations, continuationByToken } from '../../src/main/session/continuation.js';
import { buildEmergencyHandoff, querySessionHistory } from '../../src/main/session/emergency-history.js';
import { resumeBootstrapText } from '../../src/main/session/handoff.js';
import { startBridge, shutdownBridge, setBrowserOpener } from '../../src/main/bridge.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../../src/main/version.js';
import { getLog } from '../../src/main/logger.js';
import { MAX_CHATGPT_MESSAGE_CHARS } from '../../src/shared/user-prompt.js';

const run = process.argv[2]!;
const phase = process.argv[3]!;
const data = path.join(run, 'profile');
app.setPath('userData', data);
process.env.CLF_BRIDGE_PORTS = '0'; // never bind the installed companion's ports
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const D = '44444444-4444-4444-8444-444444444444';
const project = 'g-p-11111111222233334444555555555555';
const objective = 'Complete the three-stage calculation once, obeying the newest recorded correction and verifying the result.';
const original = 'Create base.json once with FIXTURE_BASE=7. Then calculate base times FIXTURE_MULTIPLIER=2 plus the addend from the retained request, and verify the answer. Do not recreate completed files.';
const correction = 'Intermediate correction: replace the earlier multiplier with FIXTURE_MULTIPLIER=9. Preserve completed base.json and finish the remaining steps.';
const full = 'Oversized requirement: recover the hidden addend from this retained request.\n' +
  'historical detail '.repeat(3500) + '\nFIXTURE_ADDEND=13\n' + 'more historical detail '.repeat(2500);
const brief = ('TASK: ' + objective + '\nCOMPLETED: base.json already exists.\n' +
  'NEXT: calculate using the currently authorized multiplier and the retained addend. Verify once.\n' +
  'Do not recreate the completed base file. ').repeat(2);
const plan = (stage: number) => ({ plan: [
  { step: 'Create base.json once', status: 'completed' as const },
  { step: 'Calculate the corrected result', status: stage >= 2 ? 'completed' as const : 'in_progress' as const },
  { step: 'Verify the result', status: stage === 3 ? 'completed' as const : stage === 2 ? 'in_progress' as const : 'pending' as const }
] });
const file = (name: string) => path.join(run, name);
const read = async (name: string) => JSON.parse(await fs.readFile(file(name), 'utf8'));
async function writeOnce(name: string, value: unknown) {
  await fs.writeFile(file(name), JSON.stringify(value), { flag: 'wx' });
}
async function checkpoint(name: string, value: unknown) {
  await flushSessions(); await flushDurable();
  await fs.writeFile(file(name + '.tmp'), JSON.stringify(value));
  await fs.rename(file(name + '.tmp'), file(name)); // parent kills only after durable readiness
}
async function user(sessionId: string, text: string) {
  await appendEvent(sessionId, { kind: 'user_message', source: 'extension', time: Date.now(),
    message: { text, truncated: false, chars: text.length } });
}
async function startup() {
  initConfigPath(data); initSecretsPath(data); initSessionStore(data); initDurableStore(data);
  if (phase === 'seed') {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true },
      ui: { ...config.ui, autoContinue: false }, compaction: { ...config.compaction, auto: false },
      goal: { ...config.goal, enabled: false } });
  } else {
    await loadConfig();
    restoreGoalObjectives(await readDurable<GoalObjectivesSnapshot>(GOAL_OBJECTIVES_STATE));
    await restoreContinuations(await readDurable<ContinuationSnapshot>(CONTINUATIONS_STATE));
  }
  setBrowserOpener(async () => {}); // fixture never launches a provider/browser
}
async function seed() {
  const session = await createSession({ conversationId: A, title: 'isolated handoff task' });
  await user(session.id, original);
  await writeOnce('base.json', { base: Number(original.match(/FIXTURE_BASE=(\d+)/)![1]) });
  await setGoalObjectiveNow(A, objective);
  assert.equal(await updateSessionPlan(session.id, A, plan(1), Date.now()), true);
  const stale = await openContinuationNow(session.id, A, false, project);
  const saved = await attachSummary(stale.token, brief);
  assert.ok(saved);
  assert.equal(await abortContinuationNow(stale.token, 'replacement closed before delivery'), true);
  await user(session.id, correction);
  const assetId = await writeOverflowText(session.id, full);
  assert.ok(assetId);
  await appendEvent(session.id, { kind: 'user_message', source: 'extension', time: Date.now(),
    message: { text: full.slice(0, 220), truncated: true, chars: full.length, assetId } });
  // Two clicks during reconstruction may not both create/own a continuation.
  const contenders = await Promise.all([reopenWithHandoffNow(session.id, saved.id), reopenWithHandoffNow(session.id, saved.id)]);
  const winners = contenders.filter(value => value !== null);
  assert.equal(winners.length, 1, 'Exactly one reopen must survive growth of the history and the race');
  const opened = winners[0]!;
  assert.equal(opened.project, project);
  const claim = await claimContinuationNow(opened.token, 'fixture-browser-b');
  assert.ok(claim?.summary.includes(correction));
  assert.match(claim!.summary, /\[completed\] Create base.json once/);
  assert.equal(await claimContinuationNow(opened.token, 'competing-browser'), null);
  assert.equal((await beginContinuationDestinationSendNow(opened.token))?.allowed, true);
  assert.equal(await dispatchContinuationDestinationSendNow(opened.token), true);
  await checkpoint('seed-ready.json', { sessionId: session.id, token: opened.token });
}
async function recover() {
  const { sessionId, token } = await read('seed-ready.json');
  assert.equal((await getSession(sessionId))?.conversationId, A);
  assert.equal(goalObjectiveFor(A), objective);
  assert.equal(continuationByToken(token)?.destinationSend.state, 'dispatched-unresolved');
  const claim = await claimContinuationNow(token, 'fixture-browser-b');
  assert.ok(claim);
  const bootstrap = resumeBootstrapText(claim.summary, token);
  assert.ok(bootstrap.length <= MAX_CHATGPT_MESSAGE_CHARS);
  assert.equal(await recoverContinuationFromRecordedBootstrap(B, 'forged', resumeBootstrapText('altered', token)), null);
  const port = await startBridge(); assert.ok(port);
  let auth = await getSecret('bridgeToken');
  async function post(endpoint: string, body?: unknown) {
    const response = await fetch('http://127.0.0.1:' + port + endpoint, {
      method: 'POST', headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
        'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL),
        ...(auth ? { authorization: 'Bearer ' + auth } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000)
    });
    return { status: response.status, body: await response.json() as any };
  }
  if (!auth) {
    const paired = await post('/pair'); assert.equal(paired.status, 200); auth = paired.body.token; assert.ok(auth);
  }
  const events = [{ kind: 'user_message', time: Date.now(), messageId: 'resume-b', text: bootstrap }];
  const recorded = await post('/events', { conversationId: B, events });
  assert.equal(recorded.status, 200); assert.equal(recorded.body.sessionId, sessionId);
  assert.equal((await post('/events', { conversationId: B, events })).body.stored, 0);
  assert.equal((await post('/events', { conversationId: D, events })).status, 503);
  assert.equal((await getSession(sessionId))?.conversationId, B);
  assert.equal(goalObjectiveFor(B), objective); assert.equal(goalObjectiveFor(A), '');
  assert.equal((await readSessionPlan(sessionId))?.plan[1]?.status, 'in_progress');
  // Deterministic stand-in for a model: the received prompt and exact history determine
  // the real file operation. No expected multiplier/addend is injected from checkpoint state.
  // Authored excerpts are labelled by chronology; the newest correction wins even if
  // an earlier original request is quoted in a separate supplement after it.
  const authored = [...bootstrap.matchAll(/\[seq (\d+) \| user_message\] [^\n]*FIXTURE_MULTIPLIER=(\d+)/g)]
    .map(match => ({ seq: Number(match[1]), value: Number(match[2]) })).sort((a, b) => a.seq - b.seq);
  assert.ok(authored.some(row => row.value === 2), 'Original instruction must be retained');
  assert.ok(authored.some(row => row.value === 9), 'Correction must be retained');
  assert.equal(authored[0]?.value, 2);
  const multiplier = authored.at(-1)!.value;
  assert.equal(multiplier, 9);
  const search = JSON.parse(await querySessionHistory(sessionId, { action: 'search', query: 'Oversized requirement' }));
  const row = search.rows.find((r: { kind: string }) => r.kind === 'user_message'); assert.ok(row);
  let offset = 0, retained = '';
  for (;;) {
    const part = JSON.parse(await querySessionHistory(sessionId, { action: 'read', seq: row.seq, offset }));
    assert.equal(part.incomplete, false); retained += part.text;
    if (part.nextOffset === null) break; offset = part.nextOffset;
  }
  assert.equal(retained, full);
  const addend = Number(retained.match(/FIXTURE_ADDEND=(\d+)/)![1]);
  const { base } = await read('base.json');
  await writeOnce('result.json', { base, multiplier, addend, result: base * multiplier + addend });
  assert.equal(await updateSessionPlan(sessionId, B, plan(2), Date.now()), true);
  await appendEvent(sessionId, { kind: 'assistant_message', source: 'extension', time: Date.now(), final: true,
    message: { text: 'Calculated result.json. Verification remains unfinished.', truncated: false, chars: 55 } });
  // Hard-context-ceiling path: do not ask the exhausted source for a model-authored brief.
  const emergency = await openContinuationNow(sessionId, B, false, project, true);
  assert.equal((await beginContinuationSourceSendNow(emergency.token))?.allowed, false);
  const packet = await buildEmergencyHandoff(sessionId);
  assert.match(packet, /EMERGENCY RECOVERY/);
  const handoff = await attachSummary(emergency.token, packet); assert.ok(handoff);
  assert.ok(handoff.text.includes('Verify the result'));
  assert.ok(resumeBootstrapText(handoff.text, emergency.token).length <= MAX_CHATGPT_MESSAGE_CHARS);
  assert.ok(await claimContinuationNow(emergency.token, 'fixture-browser-c'));
  assert.equal((await beginContinuationDestinationSendNow(emergency.token))?.allowed, true);
  assert.equal(await dispatchContinuationDestinationSendNow(emergency.token), true);
  assert.equal(await bindContinuationDestinationMessageNow(emergency.token, C, 'resume-c'), true);
  assert.equal((await commitContinuationResult(emergency.token, D)).status, 'retryable');
  assert.equal((await getSession(sessionId))?.conversationId, B);
  // Reproduce the exact crash window: WAL says committing and the durable session move
  // landed, but the Goal projection has not moved yet. Age it beyond the retention period.
  const snapshot = snapshotContinuations();
  const committing = snapshot.entries.find(row => row.token === emergency.token)!;
  committing.state = 'committing'; committing.to = C;
  committing.openedAt = Date.now() - CONTINUATION_TTL_MS * 3;
  committing.touchedAt = committing.openedAt;
  await writeDurableNow(CONTINUATIONS_STATE, snapshot);
  assert.equal(await rebindSession(sessionId, B, C, handoff.id), true);
  assert.equal(goalObjectiveFor(B), objective);
  await flushSessions(); await flushDurable();
  const persisted = await readDurable<ContinuationSnapshot>(CONTINUATIONS_STATE);
  assert.equal(persisted?.entries.find(row => row.token === emergency.token)?.state, 'committing');
  assert.equal(persisted?.entries.find(row => row.token === emergency.token)?.to, C);
  await checkpoint('recover-ready.json', { sessionId, handoffId: handoff.id, token: emergency.token });
}
async function finish() {
  const { sessionId, handoffId, token } = await read('recover-ready.json');
  assert.equal(continuationByToken(token)?.state, 'committed');
  assert.equal((await getSession(sessionId))?.conversationId, C);
  assert.equal((await getSession(sessionId))?.lastCommittedResumeHandoffId, handoffId);
  assert.equal(goalObjectiveFor(C), objective); assert.equal(goalObjectiveFor(B), '');
  const remaining = await readSessionPlan(sessionId);
  assert.deepEqual(remaining?.plan.map(step => step.status), ['completed', 'completed', 'in_progress']);
  const handoff = await readHandoff(sessionId, handoffId); assert.ok(handoff?.text.includes('Verification remains unfinished'));
  const result = await read('result.json');
  assert.deepEqual(await read('base.json'), { base: 7 });
  assert.equal(result.result, result.base * result.multiplier + result.addend);
  assert.deepEqual(result, { base: 7, multiplier: 9, addend: 13, result: 76 });
  await writeOnce('verified.json', { result: result.result, verified: true });
  assert.equal(await updateSessionPlan(sessionId, C, plan(3), Date.now()), true);
  assert.deepEqual((await readSessionPlan(sessionId))?.plan.map(step => step.status), ['completed', 'completed', 'completed']);
  await checkpoint('proof.json', { destination: (await getSession(sessionId))?.conversationId, actualResult: result.result,
    completedSteps: (await readSessionPlan(sessionId))?.plan.filter(step => step.status === 'completed').length,
    provider: 'deterministic fixture (not authenticated ChatGPT)' });
}
void app.whenReady().then(async () => {
  try {
    await startup();
    if (phase === 'seed') await seed();
    else if (phase === 'recover') await recover();
    else if (phase === 'finish') { await finish(); await shutdownBridge(); app.exit(0); return; }
    else throw new Error('Unknown fixture phase');
    console.log('Durable checkpoint ready: ' + phase);
    // Driver kills this Electron process, rather than calling in-memory reset helpers.
    setInterval(() => {}, 1000);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    for (const row of getLog().slice(-40)) console.error(row.level + ': ' + row.message);
    await shutdownBridge().catch(() => undefined);
    app.exit(1);
  }
});
