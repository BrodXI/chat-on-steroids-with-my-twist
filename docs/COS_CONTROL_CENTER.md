# CoS Control Center

## Product objective

Make GPT an operator of CoS, not merely a user of filesystem/desktop tools. Use the current Core MCP connection and existing app service owners. Avoid a generic IPC/eval/terminal backdoor or a second browser-send queue.

## Initial implementation

Two Core tools: cos_inspect (read) and cos_manage (actions). Settings → Let GPT manage CoS is a separate user-owned opt-in, default off and not transferable through backups. It never turns on existing permissions or changes credential stores. Require exact current recorded chat identity and refuse worker/helper administration. Read-only mode still applies.

- Inventory installed plugins and curated catalog; inspect tool publication, enablement and status without exposing config values or secrets. Install from the bundled catalog, restart, enable/disable (including individual tools), update and remove using PluginManager. External installs, updates and removals require native user confirmation. Refresh the provider's connector catalog through the existing durable ledger; distinguish requested from confirmed.
- List/refresh managed skills, toggle enablement, import a GitHub skill, update/remove through the existing skill package owners. Confirm imports, updates and removals locally. No implicit execution of imported instructions.
- Inspect current project and its recorded ordinary chats; read bounded, redacted authored-message pages. Ungrouped chats are self-only. Create a chat in the current project or send a message to another same-project chat with a caller-generated idempotency UUID. Existing Local control API action consent remains required. Use the existing input admission/outbox, including interrupt consent, receipt and duplicate handling. Never report queued as delivered.
- Add a local project from an already approved root, create a GitHub-only project via the current project's verified CLI account (never overwrite an existing binding), or request a native ChatGPT Project for the current CoS project. Do not approve folders or replace existing native project links. A requested native project is not yet a created project.

## Scoped chat inspection and model selection

An opted-in ordinary chat can inspect the recorded live state of an allowed chat with `cos_inspect action=chat_live` and list bounded input receipt metadata with `action=chat_inputs`. Both use the existing session read model and outbox; they recheck the exact target before returning and do not publish message bodies from the queue. An ungrouped chat remains self-only. A missing live state or unconfirmed receipt is not a completed turn or a failed Send.

`cos_inspect action=models` reads the account's observed model catalog without opening a picker. `chat_create` and `chat_send` accept an optional `selection: { model, reasoningEffort }` pair. The existing durable input admission validates the pair against the observed catalog and uses its original idempotency and interruption gates. Omitting it preserves provider selection.

## Health, managed skill review and pending input cancellation

`cos_inspect action=health` reads the existing connection, paired browser and updater status owners without disclosing endpoint addresses, credentials, raw errors or other chats. `skill_read` returns an enabled managed skill's redacted body in bounded pages, with a body revision required for subsequent pages; it never runs the skill. `skill_check` checks only the requested GitHub-managed package's update status, discarding sibling and raw error details.

`cos_manage action=chat_cancel` requires an exact session and input UUID, the ordinary-chat project scope and both Local control action switches. Cancellation rechecks ownership and pending delivery inside the existing serialized outbox before changing durable state. Opening, paired, automatic and authorized sends cannot be withdrawn by this action; human cancellation behavior is unchanged.

## Scoped search and metadata controls

The `chats` read accepts an optional title query on its current project page. `chat_find` searches a bounded page of the existing redacted user/assistant message projection, returns exact message positions and a continuation cursor, and explicitly identifies clipped content. It does not search hidden instructions, other projects or unredacted credential values. A null cursor ends the current recorded page sequence, not a guarantee that truncated text was searched.

`chat_rename` changes only the local title and preserves the original automatic title. `chat_stop` uses the exact conversation and turn with the existing durable Stop owner and refuses self-Stop. Both require Local control actions and live same-project authority. `project_rename` changes the current GitHub-only project's display label, and `project_color` changes its presentation color through the existing durable catalog. Neither changes repository binding, permissions, workspace paths or native ChatGPT project identity.

## Expansion roadmap

1. Finish project/account identity: enumerate selectable projects and chats, expand verified CLI-based GitHub-only project creation to explicit account selection, project metadata, move/rename/archive, explicit cross-project and cross-account selection; no credential extraction or unverified account rebinding. Provide native ChatGPT project creation without requiring a local folder where supported.
2. Complete plugin lifecycle: pinned custom-source review and installation, safe nonsecret configuration, native OAuth launch, version comparison and rollback, tool discovery/health probes, refresh verification/recovery. Credentials are entered in the existing native secure UI, never returned through MCP.
3. Complete skill lifecycle: list library by scope, search/read skill packages, create/edit managed skills, inspect source and revision, update checks, reviewed dependency installation, per-project scope, enable/disable, rollback, catalog refresh, safe invocation.
4. Chat orchestration: search titles and authored history; create chats with approved model/effort and project, message selected chats, wait for verified completion, collect reports, link task threads, rename/archive/move, stop/cancel exact pending work, transfer relevant context with provenance. Prevent loops, duplicate deliveries, accidental interruption, and delivery into the wrong account.
5. Agents and automation: see [Worker Control Center 2.0](COS_WORKER_CONTROL_CENTER_V2.md) for the approved detailed expansion. Reuse existing agent broker, prompt watches, schedules, goals, completion receipts and handoff. Add dependency graphs, parallel task orchestration, explicit budgets, bounded retries and lifecycle cancellation. No competing workers/outbox.
6. Operational controls: inspect connection, browser and extension health, plugin refresh state, stuck input/turn status, app version, storage, error summaries; safe reconnect/recovery and supported update request with verified post-state. Do not expose raw logs, keychain, tokens, internal transport URLs, or security-policy mutation to the model.
7. Settings and experience: safe editable preferences (appearance, notifications, chat defaults), project templates, workspace import/export, action audit trail, human-visible jobs and receipts, one place to revoke model management. Keep security/account/credential approval in local trusted UI. No remote self-authorization.

## Release gates

Run strict typecheck, existing test suite and new management contract tests. Add isolated Electron/MCP acceptance for exact caller attribution, opt-in/off/revocation, blocked and worker calls, read-only, backup non-transfer, plugin confirmation/duplicate/refresh lifecycle, skill import/update/recovery, project scope and same-project send/create/receipt, cancellation and interruptions, restart persistence, profile changes and output redaction. Verify UI state updates and translations; inspect exact CI artifacts before release. Do not merge or publish this foundation until the acceptance gaps and existing suite are resolved.
