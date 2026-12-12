# CoS Worker Control Center 2.0

Status: approved development roadmap; implementation incremental, not a shipped feature list.
Baseline: published fork commit 67ba82f6812ec5a71dad0f1c00d7760a1ae0e0a8. Develop on the isolated worker-control-center branch, reconcile against PR #53 once its independent upstream integration qualifies. Windows-first; no standalone macOS/Linux or language-only work. Preserve existing native GitHub connector as primary source-editing path, GitHub-only projects, current user consent, durable outbox and existing worker broker. No local clone requirement. Avoid unnecessary premium model usage.

## Product objective
Turn the current prime-owned ChatGPT worker families into a persistent multi-agent development system. Build on agents.ts, its accepted durable snapshots and exact identities, bridge/browser command custody, session history, prompt watches, existing Control Center, local-control API and worker UI. Do not create a second worker broker or browser-send queue. Workers are separate conversations, not in-model subagents.

## Phase 1: Reliability and evidence (highest priority)
- Persistent logical task/assignment IDs independent of family incarnation and browser chat; retain the exact original objective, later corrections, approved scope, progress, dependencies and result across restarts/compaction.
- Expose exact message receipt IDs and accepted/queued, offered, browser-accepted, acknowledged and unknown states; distinguish acknowledgment evidence from actual completion. No claim of delivery from a queued response. Bound history and return unknown for pruned or ambiguous records.
- Structured nonterminal progress, milestone checkpoints, blocker/help requests and final reports; route through the existing durable inbox. Stable report IDs, deduplicate retries, acknowledge without losing reports. Automatically derive factual progress from tool/commit/CI evidence; never invent percentages or use redundant model calls.
- Detect genuine stalls using exact session/turn, active tools, native stream/approval/working evidence, not elapsed time alone. Protect active work and user Stop/drafts/approval states.
- Bounded automatic revival of accepted unfinished tasks using current browser custody and existing retry state. Persist retry/cooldown budgets; no repeat injection following ambiguous Send. Repair workspace/project and GitHub-only identity safely; distinguish missing local workspace from authorized remote operations.
- Replace irrecoverable workers only after exact authority retirement/fencing and verified checkpoint transfer. Reconcile late output and commits without permitting concurrent mutations on the same lease. Retain useful old chats and report incomplete work.
- Optional durable prime wake on actionable reports (completion, blocker, newly runnable dependencies); coalesce, scope and rate-limit notifications. Use existing durable Continue/watch delivery; never interrupt a live prime or duplicate an acknowledged report.
- Exact pause, resume, cancel and recovery controls, task-level rather than ending unrelated workers. No automatic restart of explicitly cancelled work.

## Phase 2: Task scheduler and orchestration
Persist a task graph with prerequisites, cycle rejection, priorities, milestones, acceptance criteria, dependency results, revision/lease ownership and bounded retries. Schedule ready tasks to available workers, reuse suitable sleeping workers, dynamically reassign, preserve work when a task fails, and distinguish blocked, ready, assigned, running, recovering, reviewing, verified, failed and cancelled. Prime can split tasks, choose specialist roles (developer, tester, reviewer, researcher, integrator, optimizer), compare independent solutions, request consensus/adversarial review and enforce completion gates. Nested delegation only within an explicit inherited permission/budget envelope; no authority escalation or unbounded fan-out.

## Phase 3: Communication and shared evidence
Same-family worker peer messaging and team broadcast under prime-owned policy; structured questions/replies/help requests, decision logs, task links, shared project evidence and conflict notices. Durable bounded inboxes with acknowledgment and idempotency. Transfer relevant, redacted context between authorized project chats/workers with provenance, never blindly copy unrelated histories or secrets. Preserve isolation, send checks and explicit cross-project/account consent. Automatic summaries use recorded evidence before model-generated summaries.

## Phase 4: GitHub development automation
Allocate isolated branches/optional approved worktrees, bind exact repository/account/base SHA and task lease. GitHub-only paths must remain remote-only. Track intended file ownership and overlaps, detect conflicts before integration, record exact commit/tree/changed paths, offer safe three-way merges and independent review; never overwrite changed preimages or force push. Monitor CI jobs, assign substantive failures, distinguish infrastructure failures, reuse unchanged green evidence, and track provenance of build/artifact/checksum results. Gate integration and releases on exact source and actual test results; no worker can independently publish, sign, merge protected branches or expand credentials. Prime/user retains release authority.

## Phase 5: Worker dashboard
Task graph, live activity and health, reports/inbox receipts, current model/effort, elapsed time, branch and verified artifacts, blockers, recovery attempts, task dependencies, milestone-based progress, and permission/budget status. Provide individual and team controls for assignment, wake, pause, cancel, replace, review, retry and inspect evidence. Native trusted UI owns settings and confirmations. Show uncertainty and stale telemetry explicitly. Maintain accessibility, bounded updates and existing UI architecture.

## Phase 6: Models, budgets and resources
Use saved defaults and observed account-available models/efforts; respect explicit user choices. Per-task model and reasoning policy, user-approved premium/Astra budget, adaptive concurrency and resource pressure, queue excess work rather than evict active work, configurable limits only after safe qualification beyond current eight per family. Sleep idle workers, reuse knowledge, compact before context ceiling with durable handoff. Track measured provider-reported usage separately from estimates/unknown values. No background metering calls or costly redundant reviews; enforce bounded nested teams, retries and time budgets.

## Phase 7: Security and qualification
Exact caller/account/project/run/task identity; worker grants derived from existing trusted policy, least privilege, revocation, read-only enforcement, native consent, immutable audit facts. No worker self-authorization, arbitrary IPC/eval, cross-account leaks, credential disclosure, local path fallback, or unsafe release actions. Keep storage/version migration backward compatible, fail closed on malformed records, preserve existing workers and assignments. Test durability at every acceptance boundary, disk failure/restart, compaction and late native responses; same-worker duplicate/replacement races, stale generation and concurrent claims, active-tool/approval/draft protection, scoped reads and revocation, dependency cycles, queue pressure, budgets, provider unavailability, exact GitHub conflicts, UI performance. Require exact-head typecheck, targeted regression followed by full regression, isolated Windows Electron/browser runtime acceptance and packaging. Authenticated live provider proof is distinct from deterministic fixture proof. Do not publish unqualified builds.

## API evolution
Keep existing agents.spawn/message/status/finish compatible. Planned explicit actions: receipt, report, checkpoint, assign, dependencies, broadcast, recover, replace, pause, resume, cancel, reassign, artifacts, review, budget. Implement incrementally with strict action schemas, exact scoped identity, durable acceptance and compatibility tests. No model-visible method that grants new permission. The first increment is read-only receipt inspection and clearer aggregate delivery counters; progress/report automation and task lifecycle remain future milestones.

## Milestone tracking
- [x] Record approved roadmap.
- [x] Phase 1a: scoped receipt inspection and message IDs, targeted regression and restart proof.
- [ ] Phase 1b: structured progress reports, durable checkpoint/assignment identity, prime notifications.
- [ ] Phase 1c: bounded recovery and safe replacement, workspace restoration.
- [ ] Phase 2: task graph and scheduler.
- [ ] Phase 3: communication and shared evidence.
- [ ] Phase 4: GitHub development automation.
- [ ] Phase 5: Worker Control Center UI.
- [ ] Phase 6: models, budgets and advanced orchestration.
- [ ] Phase 7: end-to-end Windows qualification and verified release.

Every milestone records exact source, tests, limitations and completion evidence. Source implementation alone does not mark a milestone qualified.

### Phase 1a source increment
The broker now projects retained same-family receipt evidence through `agents action=receipt` with `receipt_id`; the existing `message` result includes additive `receipts` entries and `status` includes `awaiting_ack` and `acknowledged`. The lookup uses exact family and participant scope; staged/unpublished, cross-family, ambiguous or absent/pruned rows are unknown. A normal tool-result offer may revert to queued on restore because its receipt is uncertain; browser-proven acceptance retains its stronger evidence. Acknowledged message bodies are still compacted from the snapshot; the owning prime now retains up to 512 same-family acknowledgment metadata records across all recipients, using the existing v8 snapshot. The browser-final finish overlay publishes receipt evidence in the same accepted generation as queue retirement and the report; ordinary acknowledgments retain the existing debounced persistence semantics. Missing legacy, expired-family, pruned, invalid and ambiguous records are unknown, never proof of failure. No new send path, permission or scheduler is introduced. Restart, bounded history, malformed/colliding metadata, family isolation and transactional finish regressions are added. Targeted qualification: commit `db0dc5d0bf4ea7f4c648fd224e3d94448ef5a0cb`, [run 49039487278](https://github.com/BrodXI/chat-on-steroids-with-my-twist/actions/runs/49039487278), privacy and TypeScript passed; all four test files passed (509 tests, 19 platform skips). This includes the existing discovery budget, transactional finish, bounded receipt retention, caller isolation and legacy/uncertain-offer restore tests. Full regression, isolated Windows/browser runtime and packaging remain required before release.
