/**
 * Bounded logical tasks retained inside the owning prime's broker snapshot.
 * Pure graph operations: this module never opens a worker, sends a message, or
 * owns a second queue. The broker attaches exact assignment/receipt evidence.
 */
export const MAX_WORKER_TASKS = 32;
const MAX_DEPENDENCIES = 8;
const TASK_ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RECEIPT = /^[0-9a-f]{8}$/;
export type WorkerTaskState = 'pending' | 'paused' | 'assigned' | 'reviewing' | 'verified' | 'failed' | 'cancelled';
export interface TaskAssignment {
  workerId: string;
  allocationRunId: string;
  conversationId: string;
  assignmentId: string;
  messageId: string;
  messageTime: number;
}
export interface WorkerTask {
  id: string;
  objective: string;
  criteria: string;
  priority: number;
  prerequisites: string[];
  state: WorkerTaskState;
  assignment: TaskAssignment | null;
  completion: { reportId: string; text: string } | null;
  evidence: string | null;
}
export interface WorkerTaskGraph {
  revision: number;
  tasks: WorkerTask[];
}
export type TaskCommand =
  | { op: 'list' }
  | { op: 'inspect'; id: string }
  | { op: 'define'; revision: number; id: string; objective: string; criteria: string; priority: number; prerequisites: string[] }
  | { op: 'depends'; revision: number; id: string; prerequisites: string[] }
  | { op: 'pause' | 'resume' | 'cancel'; revision: number; id: string }
  | { op: 'assign'; revision: number; id?: string; worker: string }
  | { op: 'verify' | 'fail'; revision: number; id: string; evidence: string };

export const TASK_COMMAND_HELP = 'task text is JSON: {"op":"list"}; inspect(id); define(revision,id,objective,criteria,priority?,prerequisites?); depends(revision,id,prerequisites); pause/resume/cancel(revision,id); assign(revision,worker,id?); verify/fail(revision,id,evidence). Revisions come from list. Assign without id selects the highest-priority ready task. Verification is a prime decision, not independent proof.';

const error = (message: string): never => { throw new Error('TASK_GRAPH: ' + message); };
function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function exactKeys(row: Record<string, unknown>, required: string[], optional: string[] = []): boolean {
  return required.every(key => Object.hasOwn(row, key)) && Object.keys(row).every(key => required.includes(key) || optional.includes(key));
}
function matches(value: unknown, regex: RegExp): value is string {
  return typeof value === 'string' && regex.test(value);
}
function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max;
}
function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value < Number.MAX_SAFE_INTEGER - 1;
}
function priority(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 9;
}
function prerequisites(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_DEPENDENCIES && value.every(id => matches(id, TASK_ID)) &&
    new Set(value).size === value.length;
}
function graphHasValidEdges(tasks: readonly WorkerTask[]): boolean {
  const byId = new Map(tasks.map(task => [task.id, task]));
  if (byId.size !== tasks.length) return false;
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    const task = byId.get(id);
    if (!task) return false;
    visiting.add(id);
    if (!task.prerequisites.every(visit)) return false;
    visiting.delete(id);
    visited.add(id);
    return true;
  };
  return tasks.every(task => visit(task.id));
}
export function emptyTaskGraph(): WorkerTaskGraph { return { revision: 0, tasks: [] }; }

export function parseTaskCommand(text: string | undefined): TaskCommand {
  if (text === undefined) return { op: 'list' };
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return error('invalid JSON command. ' + TASK_COMMAND_HELP); }
  const row = object(raw);
  if (!row || typeof row.op !== 'string') return error('command must be an object. ' + TASK_COMMAND_HELP);
  const op = row.op;
  if (op === 'list' && exactKeys(row, ['op'])) return { op };
  if (op === 'inspect' && exactKeys(row, ['op', 'id']) && matches(row.id, TASK_ID)) return { op, id: row.id };
  if (!revision(row.revision)) return error('an exact graph revision is required.');
  const rev = row.revision;
  if (op === 'assign' && exactKeys(row, ['op', 'revision', 'worker'], ['id']) &&
      matches(row.worker, /^worker-[1-9][0-9]*$/) && (row.id === undefined || matches(row.id, TASK_ID))) {
    return { op, revision: rev, worker: row.worker, ...(typeof row.id === 'string' ? { id: row.id } : {}) };
  }
  if (!matches(row.id, TASK_ID)) return error('invalid task id.');
  const id = row.id;
  if (op === 'define' && exactKeys(row, ['op', 'revision', 'id', 'objective', 'criteria'], ['priority', 'prerequisites']) &&
      boundedText(row.objective, 2000) && boundedText(row.criteria, 500) &&
      (row.priority === undefined || priority(row.priority)) && (row.prerequisites === undefined || prerequisites(row.prerequisites))) {
    return { op, revision: rev, id, objective: row.objective.trim(), criteria: row.criteria.trim(),
      priority: typeof row.priority === 'number' ? row.priority : 0,
      prerequisites: Array.isArray(row.prerequisites) ? [...row.prerequisites] : [] };
  }
  if (op === 'depends' && exactKeys(row, ['op', 'revision', 'id', 'prerequisites']) && prerequisites(row.prerequisites))
    return { op, revision: rev, id, prerequisites: [...row.prerequisites] };
  if ((op === 'pause' || op === 'resume' || op === 'cancel') && exactKeys(row, ['op', 'revision', 'id']))
    return { op, revision: rev, id };
  if ((op === 'verify' || op === 'fail') && exactKeys(row, ['op', 'revision', 'id', 'evidence']) && boundedText(row.evidence, 500))
    return { op, revision: rev, id, evidence: row.evidence.trim() };
  return error('invalid command fields. ' + TASK_COMMAND_HELP);
}

function parseAssignment(raw: unknown): TaskAssignment | null {
  const row = object(raw);
  if (!row || !exactKeys(row, ['workerId','allocationRunId','conversationId','assignmentId','messageId','messageTime']) ||
      !matches(row.workerId, /^worker-[1-9][0-9]*$/) || !matches(row.allocationRunId, UUID) ||
      !boundedText(row.conversationId, 512) || !matches(row.assignmentId, UUID) || !matches(row.messageId, RECEIPT) ||
      typeof row.messageTime !== 'number' || !Number.isFinite(row.messageTime) || row.messageTime < 0) return null;
  return { workerId: row.workerId, allocationRunId: row.allocationRunId, conversationId: row.conversationId,
    assignmentId: row.assignmentId, messageId: row.messageId, messageTime: row.messageTime };
}
/** All-or-nothing restore: malformed graph data cannot turn a cancelled task into runnable work. */
export function parseTaskGraph(raw: unknown): WorkerTaskGraph | null {
  const graph = object(raw);
  if (!graph || !exactKeys(graph, ['revision', 'tasks']) || !revision(graph.revision) ||
      !Array.isArray(graph.tasks) || graph.tasks.length > MAX_WORKER_TASKS) return null;
  const tasks: WorkerTask[] = [];
  for (const rawTask of graph.tasks) {
    const t = object(rawTask);
    if (!t || !exactKeys(t, ['id','objective','criteria','priority','prerequisites','state','assignment','completion','evidence']) ||
        !matches(t.id, TASK_ID) || !boundedText(t.objective, 2000) || !boundedText(t.criteria, 500) ||
        !priority(t.priority) || !prerequisites(t.prerequisites) ||
        typeof t.state !== 'string' || !['pending','paused','assigned','reviewing','verified','failed','cancelled'].includes(t.state)) return null;
    const state = t.state as WorkerTaskState;
    const assignment = t.assignment === null ? null : parseAssignment(t.assignment);
    const c = object(t.completion);
    const completion = c && exactKeys(c, ['reportId','text']) && matches(c.reportId, RECEIPT) && boundedText(c.text, 4000)
      ? { reportId: c.reportId, text: c.text } : null;
    if ((t.assignment !== null && !assignment) || (t.completion !== null && !completion) ||
        (t.evidence !== null && !boundedText(t.evidence, 500))) return null;
    if (state === 'pending' || state === 'paused' || state === 'cancelled') {
      if (assignment || completion || t.evidence !== null) return null;
    } else if (state === 'assigned') {
      if (!assignment || completion || t.evidence !== null) return null;
    } else if (!assignment || !completion ||
        (state === 'reviewing' ? t.evidence !== null : !boundedText(t.evidence, 500))) return null;
    tasks.push({ id: t.id, objective: t.objective, criteria: t.criteria, priority: t.priority,
      prerequisites: [...t.prerequisites], state, assignment, completion, evidence: t.evidence as string | null });
  }
  const assigned = tasks.filter(t => t.state === 'assigned');
  if (new Set(assigned.map(t => t.assignment!.workerId)).size !== assigned.length ||
      !graphHasValidEdges(tasks)) return null;
  // A task cannot acquire an assignment unless its dependencies were verified.
  if (tasks.some(t => t.assignment && t.prerequisites.some(id => tasks.find(dep => dep.id === id)?.state !== 'verified'))) return null;
  return { revision: graph.revision, tasks };
}
export function requireTaskRevision(graph: WorkerTaskGraph, expected: number): void {
  if (graph.revision !== expected) error('STALE_REVISION: list the graph again before changing it.');
}
function replaceTask(graph: WorkerTaskGraph, task: WorkerTask): WorkerTaskGraph {
  if (!revision(graph.revision + 1)) return error('revision limit reached.');
  return { revision: graph.revision + 1, tasks: graph.tasks.map(old => old.id === task.id ? task : old) };
}
export function taskById(graph: WorkerTaskGraph, id: string): WorkerTask {
  return graph.tasks.find(t => t.id === id) ?? error('unknown task id.');
}
export function taskIsReady(graph: WorkerTaskGraph, task: WorkerTask): boolean {
  return task.state === 'pending' && task.prerequisites.every(id => graph.tasks.find(t => t.id === id)?.state === 'verified');
}
export function readyTasks(graph: WorkerTaskGraph): WorkerTask[] {
  return graph.tasks.filter(t => taskIsReady(graph, t)).sort((a,b) => b.priority - a.priority || a.id.localeCompare(b.id));
}
export function selectReadyTask(graph: WorkerTaskGraph, command: Extract<TaskCommand, { op: 'assign' }>): WorkerTask {
  requireTaskRevision(graph, command.revision);
  const task = command.id ? taskById(graph, command.id) : readyTasks(graph)[0];
  if (!task || !taskIsReady(graph, task)) return error('no matching ready task; prerequisites must be verified.');
  return task;
}
export function taskBrief(graph: WorkerTaskGraph, task: WorkerTask): string {
  const deps = task.prerequisites.map(id => {
    const dep = taskById(graph, id);
    return id + ': ' + dep.evidence + ' (completion receipt ' + dep.completion!.reportId + ')';
  });
  const prompt = 'Logical task ' + task.id + '\n\nObjective:\n' + task.objective +
    '\n\nAcceptance criteria:\n' + task.criteria +
    (deps.length ? '\n\nPrime-verified prerequisites and evidence:\n' + deps.join('\n') : '') +
    '\n\nReport work and evidence through the existing agents report/finish actions.';
  if (prompt.length > 4000) return error('task brief exceeds the delivery limit; shorten criteria or prerequisite evidence.');
  return prompt;
}
export function bindTaskAssignment(graph: WorkerTaskGraph, id: string, assignment: TaskAssignment): WorkerTaskGraph {
  const task = taskById(graph, id);
  if (!taskIsReady(graph, task) || graph.tasks.some(t => t.state === 'assigned' && t.assignment?.workerId === assignment.workerId))
    return error('task or worker already assigned.');
  return replaceTask(graph, { ...task, state: 'assigned', assignment });
}
export function finishTaskAssignment(graph: WorkerTaskGraph, identity: TaskAssignment,
  completion: NonNullable<WorkerTask['completion']>): WorkerTaskGraph {
  const task = graph.tasks.find(t => t.state === 'assigned' && t.assignment &&
    t.assignment.workerId === identity.workerId && t.assignment.allocationRunId === identity.allocationRunId &&
    t.assignment.conversationId === identity.conversationId && t.assignment.assignmentId === identity.assignmentId &&
    t.assignment.messageId === identity.messageId && t.assignment.messageTime === identity.messageTime);
  if (!task || !boundedText(completion.text, 4000)) return graph;
  return replaceTask(graph, { ...task, state: 'reviewing', completion });
}
export function editTaskGraph(graph: WorkerTaskGraph, command: Exclude<TaskCommand, {op:'list' | 'inspect' | 'assign'}>): WorkerTaskGraph {
  requireTaskRevision(graph, command.revision);
  if (command.op === 'define') {
    if (graph.tasks.length >= MAX_WORKER_TASKS || graph.tasks.some(t => t.id === command.id)) return error('task limit or duplicate id (including cancelled IDs).');
    const task: WorkerTask = { id: command.id, objective: command.objective, criteria: command.criteria,
      priority: command.priority, prerequisites: [...command.prerequisites], state:'pending', assignment:null, completion:null, evidence:null };
    const next = { revision: graph.revision + 1, tasks: [...graph.tasks, task] };
    if (!revision(next.revision) || !graphHasValidEdges(next.tasks)) return error('unknown prerequisite or dependency cycle.');
    return next;
  }
  const task = taskById(graph, command.id);
  switch (command.op) {
    case 'depends': {
      if (task.state !== 'pending' && task.state !== 'paused') return error('cannot revise prerequisites after assignment or cancellation.');
      const next = replaceTask(graph, { ...task, prerequisites: [...command.prerequisites] });
      if (!graphHasValidEdges(next.tasks)) return error('unknown prerequisite or dependency cycle.');
      return next;
    }
    case 'pause':
      if (task.state !== 'pending') return error('only unassigned pending tasks may be paused; active work is not interrupted.');
      return replaceTask(graph, { ...task, state:'paused' });
    case 'resume':
      if (task.state !== 'paused') return error('only paused tasks may resume; cancelled tasks cannot revive.');
      return replaceTask(graph, { ...task, state:'pending' });
    case 'cancel':
      if (task.state !== 'pending' && task.state !== 'paused') return error('only unassigned tasks may be cancelled; active or accepted work requires reconciliation.');
      return replaceTask(graph, { ...task, state:'cancelled' });
    case 'verify':
    case 'fail':
      if (task.state !== 'reviewing') return error('an exact reported completion must be reviewed first.');
      return replaceTask(graph, { ...task, state:command.op === 'verify' ? 'verified' : 'failed', evidence: command.evidence });
  }
}
