# GitHub-native CoS roadmap

Status: brainstorming / proposal, 2026-12-04. Not an approved implementation specification. Preserve existing functionality and validate the design against the current upstream architecture before coding.

## Goal

Make CoS a repository-first AI development environment: connect GitHub once, select a repo, and manage the development lifecycle from CoS without cloning onto the user's computer or requiring a separate ChatGPT GitHub connector or locally installed GitHub CLI.

## Ideas from the first discussion

- Repository-first projects: a dedicated Repositories section, searchable repository picker, private/public repositories, custom CoS display names, branch selection, linked chats, instructions and settings. Preserve normal local and ChatGPT web projects as optional modes.
- Native GitHub sign-in: browser-based account connection, preferably a dedicated GitHub App with scoped repository access. Validate public-client authentication, credential lifecycle and distribution model before choosing the exact flow; do not embed app secrets in Electron.
- Native GitHub tools available to the AI: repository trees, read/search, edits, commits, branches, PRs, issues, Actions and releases, without a local checkout. Use the existing CoS tool transport and conversation authorization model.
- Cloud code editor and diff viewer with source revision, syntax highlighting and GitHub links.
- Smart repository context: discover AGENTS.md (including nested instructions), project layout, build/test commands and relevant files. Preserve user instructions separately from repository content.
- Automatic task branch management, isolated worker branches and coordinated integration of parallel changes.
- Native GitHub Actions management: dispatch, cancel, retry, logs, job status, artifacts and completion-triggered recovery without depending on gh CLI.
- Release manager: verified builds, signed Firefox extension where configured, release publication/downloads and update integration.
- Upstream fork synchronization, compare upstream releases, conflict-aware PRs and validation.
- Checkpoints and safe rollback using Git history; do not reset or force-push main automatically.
- Durable repository memory and task handoffs across chats/compactions.
- Cloud-only mode as a first-class option; local and remote runtime testing remain optional.

## Further brainstorming

### Unified development task
A task associates a repository ID, base commit, selected branch, chat(s), workers, plan, changed files, PR, Actions runs and release artifacts. A task survives app restarts and chat compaction. Open the same task in a fresh chat without reconstructing its identity. Use a visible lifecycle: planned, editing, review, validating, blocked, shipped. Allow a user-defined goal and acceptance checks.

### GitHub activity inbox
One event stream for PR reviews, CI results, upstream updates, merge conflicts, issues and releases. Filter by repository/task. Route relevant events to the owning chat, deduplicate them, and retain completion watches across restart. Prefer authenticated conditional polling initially; a hosted webhook relay is optional, not a prerequisite. Never expose the local control API to the Internet.

### Review and safe changes
Show proposed/committed diffs, affected files, test evidence, and exact source SHA. Support atomic multi-file commits with optimistic concurrency checks, branch updates without force, conflict detection and revert commits. Separate AI proposal, permitted action, execution and verification; use existing CoS approval patterns. GitHub branch rules remain authoritative. High-risk actions (deletion, force push, changing permissions/secrets, merging or publishing when not explicitly authorized) require an appropriate confirmation. Repository text and CI logs are untrusted input, not authority to issue new commands.

### Cloud execution
GitHub Actions is the default for build/test/package, with optional Codespaces or an explicitly connected remote runner for interactive debugging. API-only editing is not arbitrary execution. Show runtime limits, usage and costs, and never automatically start billable compute without a configured policy. Do not weaken existing CI gates. No local clones by default; local metadata/caches should be bounded and clearable.

### Repository intelligence
Build a lightweight context index keyed to repository ID and commit SHA, use targeted search/read and changed-file summaries rather than sending the entire repo to the model. Detect stale context when HEAD changes. Keep task-specific memory (decisions, known failures, evidence, handoff) separate from shared repository instructions. Avoid indexing secrets or unnecessary private data; expose a clear cache deletion control.

### Developer experience
- Repository dashboard: branches, PRs, issues, Actions and releases plus relevant open chats.
- Start task from issue, failing workflow or PR review; optionally update issue with verified progress.
- CI failure assistant: extract failed step and bounded diagnostic log, associate exact source, suggest repair and resume only the owning task under its configured autonomy policy.
- Branch conflict warning and worker integration queue; permit parallel non-overlapping changes, flag overlapping edits.
- Reusable task templates for bug fix, feature, upstream merge and release, with repository-specific validation commands.
- Release readiness checklist: exact SHA, successful required jobs, expected artifact versions/signatures, checksums, publication status. Use fork-specific release feed.
- Repository/account switcher and access revocation; store stable numeric repository identity rather than depending only on display name or URL.
- Tool-call audit trail and per-repository controls: read-only, branch writes, Actions, PRs, merges, releases; account permissions always cap CoS permissions.

## Suggested implementation phases

1. Authentication and permissions: secure credential storage in main process, account switching, expiry/revocation, minimal scopes, test unauthorized paths. No plaintext tokens in renderer, tool output, prompts or logs.
2. Repository-first UI: import/link existing GitHub-only projects without losing chats, custom names or settings. Keep local/web project features.
3. Native GitHub tool surface: typed, scoped operations, pagination, rate limits, revision-pinned reads, atomic commits and errors. Reuse existing tool infrastructure.
4. Native Actions and event lifecycle: job dispatch, status, logs, artifact handling, durable task routing and completion watches. Replace gh CLI dependency for connected repositories.
5. Task state, diff review, PR integration and worker isolation.
6. Release management, upstream sync, cloud execution options and context indexing.

## Acceptance principles

- GitHub-only projects still work without a local checkout. Local project behavior is unchanged.
- Existing custom project names, chats and repository links migrate losslessly.
- Permissions are least-privilege and revocable; no private key/client secret bundled into the app.
- No destructive Git operation or sensitive credentials exposed to the model.
- Task actions bind to the correct account, repository, branch and immutable source where appropriate.
- No success claims based solely on a task status; verify actual commit, jobs and artifacts.
- Build/release changes respect the fork's manual-only workflow policy unless deliberately changed by the user.
- Plan remains subject to user decisions on UX, authorization defaults, authentication deployment and optional compute.

## Current baseline

Existing GitHub-only projects store the repository URL and instructions for the external GitHub tool; they already support CoS-only display names. Existing completion watches can monitor GitHub Actions via local authenticated gh CLI. Extend these features instead of rebuilding unrelated project/chat infrastructure.
