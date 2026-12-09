/** Real isolated Electron processes, production repair worker/recorder verdict in a
 * synthetic browser, real bridge/outbox and filesystem work. Not an authenticated provider. */
import { app } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { defaultConfig, initConfigPath, loadConfig, saveConfig } from '../../src/main/config.js';
import { initSecretsPath, getSecret } from '../../src/main/secrets.js';
import { initDurableStore, readDurable, flushDurable } from '../../src/main/durable.js';
import { initSessionStore, getSession, readSessionPlan, updateSessionPlan, flushSessions, readCompletedFinal } from '../../src/main/session/store.js';
import { GOAL_OBJECTIVES_STATE, restoreGoalObjectives, setGoalObjectiveNow, goalObjectiveFor,
  type GoalObjectivesSnapshot } from '../../src/main/goal.js';
import { configureInputDelivery, listInputs } from '../../src/main/session/input.js';
import { startBridge, shutdownBridge, setBrowserOpener, recoveryInputAllowed, recoveryHeldByCalls,
  sessionInputActivity } from '../../src/main/bridge.js';
import { querySessionHistory } from '../../src/main/session/emergency-history.js';
import { APP_VERSION, BRIDGE_PROTOCOL } from '../../src/main/version.js';
import { getLog } from '../../src/main/logger.js';

const run = process.argv[2]!;
const phase = process.argv[3]!;
const data = path.join(run, 'profile');
app.setPath('userData', data);
process.env.CLF_BRIDGE_PORTS = '0';
const CHAT = '11111111-1111-4111-8111-111111111111';
const original = 'Create base.json exactly once with FIXTURE_BASE=7. Calculate the base times FIXTURE_MULTIPLIER=2 plus FIXTURE_ADDEND=13, then verify. Preserve completed work.';
const correction = 'Intermediate correction: replace the old multiplier with FIXTURE_MULTIPLIER=9. Finish the remaining steps without recreating base.json.';
const objective = 'Complete all three steps once, honoring the latest correction.';
const question = 'corrected-question', turn = 'corrected-turn', owner = 'fixture-replacement-document';
const plan = (stage: number) => ({ plan: [
  { step: 'Create base.json once', status: 'completed' as const },
  { step: 'Calculate corrected result', status: stage >= 2 ? 'completed' as const : 'in_progress' as const },
  { step: 'Verify result', status: stage === 3 ? 'completed' as const : stage === 2 ? 'in_progress' as const : 'pending' as const }
] });
const file = (name: string) => path.join(run, name);
const read = async (name: string) => JSON.parse(await fs.readFile(file(name), 'utf8'));
const writeOnce = (name: string, value: unknown) => fs.writeFile(file(name), JSON.stringify(value), { flag: 'wx' });
const record = (name: string, value: unknown) => fs.appendFile(file(name), JSON.stringify(value) + '\n');
const count = async (name: string) => (await fs.readFile(file(name), 'utf8')).trim().split('\n').filter(Boolean).length;
const claim = (id: string, document: string) => post('/input/claim', { id, owner: document, conversationId: CHAT, requiresAuthorization: true });
const authorize = async (id: string, document: string, text: string) => {
  const result = await post('/input/claim', { id, owner: document, conversationId: CHAT, authorize: true });
  if (result.data.ok === true) await record('synthetic-sends.jsonl', { id, document, text });
  return result.data.ok;
};
const ack = (id: string, document: string, messageId: string) => post('/input/ack', { id, owner: document, conversationId: CHAT, messageId });
async function checkpoint(name: string, value: unknown, flush = true) {
  if (flush) { await flushSessions(); await flushDurable(); }
  await fs.writeFile(file(name + '.tmp'), JSON.stringify(value));
  await fs.rename(file(name + '.tmp'), file(name));
}
let port: number, auth: string | null;
async function call(endpoint: string, options?: { method?: string; body?: string }) {
  const response = await fetch('http://127.0.0.1:' + port + endpoint, {
    method: options?.method ?? 'GET', headers: { origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop',
      'x-extension-version': APP_VERSION, 'x-extension-protocol': String(BRIDGE_PROTOCOL),
      ...(auth ? { authorization: 'Bearer ' + auth } : {}),
      ...(options?.body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(options?.body === undefined ? {} : { body: options.body }), signal: AbortSignal.timeout(15000)
  });
  return { ok: response.ok, status: response.status, data: await response.json() as any };
}
const post = (endpoint: string, body?: unknown) => call(endpoint, { method: 'POST',
  ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const events = (rows: unknown[]) => post('/events', { conversationId: CHAT, events: rows });
const notice = () => ({ kind: 'chat_error', time: Date.now(), turnId: turn, reason: 'recorder_stalled',
  text: 'No visible progress for ten minutes. The app could not confirm that this turn finished.', recoverable: true });
async function startup() {
  initConfigPath(data); initSecretsPath(data); initSessionStore(data); initDurableStore(data);
  if (phase === 'initialize') {
    const config = defaultConfig();
    await saveConfig({ ...config, sessions: { ...config.sessions, record: true },
      ui: { ...config.ui, autoContinue: true }, compaction: { ...config.compaction, auto: false },
      goal: { ...config.goal, enabled: false } });
  } else {
    await loadConfig();
    restoreGoalObjectives(await readDurable<GoalObjectivesSnapshot>(GOAL_OBJECTIVES_STATE));
  }
  setBrowserOpener(async () => {});
  configureInputDelivery({ recoveryAllowed: recoveryInputAllowed, callsHoldRecovery: recoveryHeldByCalls,
    activity: sessionInputActivity, applyAutomation: async () => {}, changed: () => {} });
  port = (await startBridge())!; assert.ok(port);
  auth = await getSecret('bridgeToken');
  if (phase === 'initialize') {
    assert.equal(auth, null);
    const paired = await post('/pair'); assert.equal(paired.status, 200); auth = paired.data.token; assert.ok(auth);
    await checkpoint('pairing.json', { digest: createHash('sha256').update(auth!).digest('hex') });
  } else {
    assert.ok(auth, 'The isolated OS-backed pairing must survive restart; never replace unreadable credentials');
    assert.equal(createHash('sha256').update(auth).digest('hex'), (await read('pairing.json')).digest);
  }
}
async function seed() {
  const first = await events([{ kind: 'user_message', time: Date.now(), messageId: 'original-question', text: original },
    { kind: 'turn_start', time: Date.now(), turnId: 'first-turn' }]);
  assert.equal(first.status, 200); const sessionId = first.data.sessionId; assert.ok(sessionId);
  await writeOnce('base.json', { base: Number(original.match(/FIXTURE_BASE=(\d+)/)![1]) });
  await setGoalObjectiveNow(CHAT, objective);
  assert.equal(await updateSessionPlan(sessionId, CHAT, plan(1), Date.now()), true);
  assert.equal((await events([{ kind: 'turn_end', time: Date.now(), turnId: 'first-turn', outcome: 'interrupted' },
    { kind: 'user_message', time: Date.now(), messageId: question, text: correction },
    { kind: 'turn_start', time: Date.now(), turnId: turn }, notice(),
    { kind: 'turn_end', time: Date.now(), turnId: turn, outcome: 'stalled' }])).status, 200);
  // Persist setup, then let the repair HTTP response alone prove outbox custody.
  await flushSessions(); await flushDurable();
  const status = await call('/status'); assert.equal(status.status, 200);
  const repair = status.data.repairs.find((row: { conversationId: string }) => row.conversationId === CHAT);
  assert.equal(repair?.stallQuestionId, question); assert.equal(repair?.reason, 'assistant-error');
  // Execute the shipped worker and the shipped local stall predicate. Only browser/DOM
  // observations are synthetic. The worker's claim and ACK go to the real HTTP bridge.
  const content = (await fs.readFile('extension/content.js', 'utf8')).replace(/\r\n/g, '\n');
  const start = content.indexOf('function currentRecorderStall(');
  assert.ok(start >= 0);
  const verdict = vm.runInNewContext(content.slice(start, content.indexOf('\n  }', start) + 4) + '\ncurrentRecorderStall', {
    alive: true, conversationId: CHAT, turnId: turn, stallReported: true, stopRequestedAt: 0,
    lastChangeAt: 1, STALL_MS: 600_000, Date: { now: () => 700_001 }, openedUserMessageId: question,
    deliberateTurnLive: () => false, currentAssistantError: () => false, turnProgressSource: 'page-text',
    userMessagePresent: () => true, pendingTools: 0, nativeBusy: false,
    desktopInputBusy: false, job: null, fiberTerminalMessageId: null,
    CLF_DOM: { conversationId: () => CHAT, generating: () => false, approvalWaiting: () => false,
      turns: () => [{ role: 'user' }, { role: 'assistant' }], messages: () => [{ role: 'user', id: question }] },
    fiberTurnFor: () => ({ conversationId: CHAT, endMessageId: null, calls: [] })
  });
  assert.equal(verdict(), 'stalled');
  const worker = (await fs.readFile('extension/background.js', 'utf8')).replace(/\r\n/g, '\n');
  const tab = { id: 76, url: 'https://chatgpt.com/c/' + CHAT };
  const perform = vm.runInNewContext(worker.slice(worker.indexOf('async function performBrowserRepairs('),
    worker.indexOf('\nfunction conversationStillOpen(')) + '\nperformBrowserRepairs', {
    tabConversations: { '76': CHAT }, tabDocuments: { '76': 'stalled-document' },
    conversationFromUrl: () => CHAT, conversationForTab: () => CHAT,
    createChatTab: () => { throw Error('Unexpected duplicate tab'); },
    call, tabReply: async (_id: number, message: { type: string }) => message.type === 'clf-page-status'
      ? { ok: true, conversationId: CHAT, streaming: false, assistantError: false, recorderStalled: verdict() === 'stalled' }
      : { safe: true, revision: 1, turnId: turn, questionId: question, recorderStallState: verdict() },
    chrome: { tabs: { query: async () => [tab], get: async () => tab, update: async () => {},
      reload: async () => record('synthetic-reloads.jsonl', { token: repair.token }) } },
    CHATGPT_TAB_URLS: ['https://chatgpt.com/*']
  });
  await perform([repair], {});
  assert.equal(await count('synthetic-reloads.jsonl'), 1);
  const rows = (await listInputs()).filter(row => row.sessionId === sessionId && row.recovery);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.recovery?.questionId, question);
  assert.equal(rows[0]!.recovery?.postReloadError, true);
  assert.equal(rows[0]!.state, 'queued');
  assert.equal((await post('/repairs/claim', { token: repair.token })).data.allowed, false);
  await checkpoint('seed-ready.json', { sessionId, inputId: rows[0]!.id }, false);
}
async function recover() {
  const { sessionId, inputId } = await read('seed-ready.json');
  assert.equal(goalObjectiveFor(CHAT), objective);
  assert.equal((await readSessionPlan(sessionId))?.plan[1]?.status, 'in_progress');
  const row = (await listInputs()).find(entry => entry.id === inputId);
  assert.equal(row?.state, 'queued'); assert.equal(row?.recovery?.questionId, question);
  // A reappearing stale stall after process restart must not acquire a second reload.
  assert.equal((await events([notice()])).status, 200);
  assert.ok(!(await call('/status')).data.repairs.some((entry: { reason: string }) => entry.reason === 'assistant-error'));
  assert.ok(getLog().some(entry => entry.message.includes('recorder stall reload already confirmed')),
    'The durable reload guard must actually reject the stale repair, not pass vacuously');
  // Exercise the real grace, not a clock that goes backwards after restart.
  const deadline = row?.silenceBoundary?.listenUntil;
  assert.equal(typeof deadline, 'number', 'Confirmed reload must persist its grace deadline');
  const remaining = deadline! - Date.now();
  if (remaining > 0) {
    assert.equal((await claim(inputId, owner)).data.input, null);
    await new Promise(resolve => setTimeout(resolve, remaining + 100));
  }
  const claimed = (await claim(inputId, owner)).data.input; assert.ok(claimed);
  assert.match(claimed.text, /continue|resume|carry on|keep (?:going|working)|pick up/i);
  assert.equal((await claim(inputId, 'competing-document')).data.input, null);
  assert.equal(await authorize(inputId, owner, claimed.text), true);
  assert.equal(await authorize(inputId, owner, claimed.text), false);
  assert.equal(await count('synthetic-sends.jsonl'), 1);
  // The synthetic provider accepted the exact frozen prompt. Interrupt before ACK.
  await writeOnce('provider-send.json', { id: inputId, text: claimed.text, messageId: 'continue-receipt' });
  await checkpoint('recover-ready.json', { sessionId, inputId }, false);
}
async function finish() {
  const { sessionId, inputId } = await read('recover-ready.json');
  const sent = await read('provider-send.json');
  const row = (await listInputs()).find(entry => entry.id === inputId); assert.ok(row?.sendAuthorizedAt !== undefined);
  assert.equal((await claim(inputId, 'competing-document')).data.input, null);
  assert.equal(await authorize(inputId, owner, sent.text), false);
  assert.equal(await authorize(inputId, 'competing-document', sent.text), false);
  assert.equal((await ack(inputId, owner, sent.messageId)).data.ok, true);
  assert.equal((await ack(inputId, owner, sent.messageId)).data.ok, true);
  // The replacement provider document journals the actual delivered question and
  // subsequent turn. The original outbox owner can reconcile a late exact ACK.
  assert.equal((await events([{ kind: 'user_message', time: Date.now(), messageId: sent.messageId, text: sent.text },
    { kind: 'turn_start', time: Date.now(), turnId: 'resumed-turn' }])).status, 200);
  assert.equal((await listInputs()).find(entry => entry.id === inputId)?.messageId, sent.messageId);
  assert.equal((await listInputs()).filter(entry => entry.sessionId === sessionId && entry.recovery).length, 1);
  assert.equal((await getSession(sessionId))?.conversationId, CHAT);
  assert.equal(goalObjectiveFor(CHAT), objective);
  const query = JSON.parse(await querySessionHistory(sessionId, { action: 'search', query: 'FIXTURE_MULTIPLIER' }));
  const rows = query.rows.filter((entry: { kind: string }) => entry.kind === 'user_message').sort((a: { seq: number }, b: { seq: number }) => a.seq - b.seq);
  assert.equal(rows.length, 2);
  const requirements = await Promise.all(rows.map(async (entry: { seq: number }) =>
    JSON.parse(await querySessionHistory(sessionId, { action: 'read', seq: entry.seq })).text as string));
  assert.ok(requirements[0]!.includes(original)); assert.ok(requirements[1]!.includes(correction));
  const multiplier = Number(requirements.at(-1)!.match(/FIXTURE_MULTIPLIER=(\d+)/)![1]);
  const addend = Number(requirements[0]!.match(/FIXTURE_ADDEND=(\d+)/)![1]);
  const { base } = await read('base.json');
  await writeOnce('result.json', { result: base * multiplier + addend });
  assert.equal(await updateSessionPlan(sessionId, CHAT, plan(2), Date.now()), true);
  const result = await read('result.json'); assert.equal(result.result, 76);
  await writeOnce('verified.json', { result: result.result, verified: true });
  assert.equal(await updateSessionPlan(sessionId, CHAT, plan(3), Date.now()), true);
  assert.equal((await events([{ kind: 'assistant_message', time: Date.now(), turnId: 'resumed-turn',
    messageId: 'resumed-final', state: 'final', final: true, text: 'Calculated and verified result.json: ' + result.result },
    { kind: 'turn_end', time: Date.now(), turnId: 'resumed-turn', outcome: 'completed' }])).status, 200);
  assert.ok(await readCompletedFinal(sessionId, CHAT, 'resumed-turn'));
  assert.ok(!(await call('/status')).data.repairs.some((entry: { reason: string }) => entry.reason === 'assistant-error'));
  await checkpoint('proof.json', { actualResult: result.result,
    completedSteps: (await readSessionPlan(sessionId))?.plan.filter(step => step.status === 'completed').length,
    reloads: await count('synthetic-reloads.jsonl'), sends: await count('synthetic-sends.jsonl'), provider: 'deterministic fixture (not authenticated ChatGPT)' });
}
void app.whenReady().then(async () => {
  try {
    await startup();
    if (phase === 'initialize') { await shutdownBridge(); app.quit(); return; }
    if (phase === 'seed') await seed();
    else if (phase === 'recover') await recover();
    else if (phase === 'finish') { await finish(); await shutdownBridge(); app.exit(0); return; }
    else throw Error('Unknown fixture phase');
    console.log('Durable checkpoint ready: ' + phase);
    setInterval(() => {}, 1000);
  } catch (error) {
    console.error(error instanceof Error ? error.stack : String(error));
    for (const row of getLog().slice(-50)) console.error(row.level + ': ' + row.message);
    await shutdownBridge().catch(() => undefined); app.exit(1);
  }
});
