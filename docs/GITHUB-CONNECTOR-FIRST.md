# GitHub connector-first development

GitHub-only projects store a repository URL and use ChatGPT's connected GitHub tool by default. No clone, local workspace, or CoS native account is required. In the repository dialog, new projects require verified GitHub CLI authentication; select a repository or enter its exact URL. CoS stores its numeric account and repository identity, not a credential. The optional legacy Native GitHub panel is available only for previously linked projects. Existing native links and chats are preserved.

Core `github_read` uses the explicitly verified CLI project binding for bounded repository reads; `github_write` uses it for workflow dispatch without custom inputs, retry failed jobs and cancellation. It does not require a second native credential. CLI-only branch, commit and pull request operations and custom-input dispatch remain with the primary ChatGPT GitHub connector or the GitHub website. Matching legacy native connections retain their original content operations and restricted grants. A legacy-native-only project with no saved native credential may use CLI reads only if its saved numeric account and repository identities match. Reconnect the same repository with GitHub CLI in the CoS picker to enable its CLI workflow controls. Existing project and conversation identities are retained. No fallback occurs after native authentication or permission denial. The ChatGPT connector is independently authorized.

A GitHub Actions watch for a URL-only project still uses the authenticated GitHub CLI. New watches for legacy-native-only projects with a positively absent native credential can use the exactly matching saved CLI account and repository; locked, unreadable or invalid credential storage is not proof of absence. Previously bound watches retain their saved account, repository and provider identity. A verified workflow attempt is deduplicated per session and numeric account/repository even across a provider change; an existing watch is not silently reassigned.

## GitHub CLI (recommended for automation)

New GitHub-project chats, including workers and a project-change note, receive the exact project URL and instructions to use ChatGPT's GitHub connector first, then check for an installed and authenticated GitHub CLI when command access is allowed. This does not install software, start a process during prompt preparation, or require a local checkout. The agent is instructed to scope every remote command to the exact project and respect read-only and command restrictions.

For a beginner, open a terminal on the computer running CoS:

1. Windows: `winget install --id GitHub.cli --exact` in PowerShell or Windows Terminal. macOS: `brew install gh` if Homebrew is installed. For other systems or missing package managers, follow the installer instructions at https://cli.github.com/.
2. Reopen the terminal and run `gh --version`. If CoS still cannot find it, restart CoS to refresh its PATH.
3. Run `gh auth status --hostname github.com`. If not signed in, run `gh auth login --hostname github.com --web --git-protocol https` and follow GitHub's browser authorization prompts. Do not share the device code or token in chat.
4. Confirm login and verify the exact repository with `gh repo view github.com/OWNER/REPO --json nameWithOwner,isPrivate,defaultBranchRef`. Select the correct account or request repository/SSO access if needed.

Use `--repo github.com/OWNER/REPO` for remote commands supporting that flag, and explicit `repos/OWNER/REPO/...` paths with `gh api --hostname github.com`. Register a completion watch for the exact Actions run URL. These are agent instructions, not a new CLI sandbox or permission system; existing CoS command restrictions and GitHub authorization still apply. A separate GitHub App registration is not needed for this recommended workflow.

## Register a dedicated GitHub App (one time per distribution)

This alternative is optional and not required for the recommended CLI workflow. A GitHub account owner must register the app at https://github.com/settings/apps/new before a branded build can offer sign-in with no manually entered client ID.

1. Give the app a unique name and the project's public homepage; enable device flow, disable webhooks if unused, and enable expiration of user access tokens.
2. Grant repository Metadata (read, automatically required), Actions (read/write), Contents (read/write for optional native branch commits), and Pull requests (read/write for optional draft PRs). Do not grant administration, secrets, or organization access. GitHub App permissions and repository installation selection cap the user token.
3. Install the app on the desired public/private repositories. The app's user device authorization does not itself install the app on repositories.
4. Set the **public** App Client ID in `src/main/github-app-registration.ts` once for the distribution. Existing CI packaging then picks it up without per-user configuration. Alternatively set `COS_GITHUB_APP_CLIENT_ID` in the Electron build environment (`npm run build` or packaging) to override the registered ID for a custom distribution. No client secret, private key, or access token belongs in the source or build environment.
5. Build the app. Open a repository dialog, expand Native GitHub, click Sign in with GitHub, enter the displayed code in the GitHub browser, authorize the app, select the repository, and click Connect. The existing OS-backed storage and device-flow token refresh are used.

Unconfigured development builds can still use a self-registered GitHub App: open Advanced and enter its public Client ID, or use the existing fine-grained token option if needed. Neither option is required for repository operations through ChatGPT.

## Validation

Verify GitHub-only projects still open and generate connector-first instructions without a native account. Test private repository access through the ChatGPT connector independently. For the installed app, verify the CLI-bound private repository and its account identity, dispatch an approved harmless workflow, and confirm the completion watch fires exactly once. Test a legacy native connection separately only when explicitly desired. Do not claim private native access or successful sign-in based only on mock tests.

## Account-first project creation

CoS uses the installed official GitHub CLI and its credential store; it does not extract OAuth tokens. The account status is checked live. If CLI is missing, the picker provides installation commands and the official installation website. Existing CLI login is reused. Sign in launches the official browser authorization page automatically when the device code appears. CoS does not change the user's Git protocol or clipboard preference. Cancel or close the dialog to stop the pending attempt; account switching and sign-out affect other apps sharing the local CLI login.

New projects store the verified numeric account and repository IDs. Existing native and URL-only projects retain their data and conversations. Reconnecting an existing project requires verifying the same repository identity. Repository listing is paged and includes private repositories available to the active account; an exact URL can also be verified directly. GitHub CLI completion watches for CLI-bound projects check the pinned account and repository before reading run status. Previously saved native watches preserve their original authority. The account-wide CLI credential is independent of the native ChatGPT GitHub connector; CoS does not grant ChatGPT new permissions.

## Repository dashboard and management

The existing project's GitHub repository menu includes a bounded dashboard for branches, commits, pull requests, issues, workflows, workflow runs and releases. It reads on expansion or refresh, shows individual unavailable sections, and opens official repository pages. With a verified CLI binding, users can explicitly dispatch a workflow on a verified branch, retry failed jobs, cancel an active run, list bounded artifact metadata, and choose a development target. Workflow mutations require a native confirmation and recheck account, repository and target state; ambiguous responses are not retried. Workflows requiring custom inputs and artifact downloads remain available through GitHub's website or the native ChatGPT connector. No assets are automatically downloaded.

The project dashboard also shows durable completion watches across the project's chats. Run details expose recent jobs and failed step names, and an explicit Failed logs button reads a bounded log tail locally. Raw logs are not inserted into GPT prompts. Refresh is on demand; existing persisted completion watches independently check run completion while CoS is running and catch up after restart.

### Acceptance and boundaries

The new account picker uses CLI login; existing browser credentials are not imported or read by CoS. GitHub CLI normally uses an OS credential store, but can fall back to a plaintext configuration file when the keyring is unavailable. CoS does not request insecure storage. Account switching and sign-out apply to the shared CLI, including ordinary local-project GitHub commands; those retain their existing active-account behavior. Explicit CLI project reconnect changes the saved account only after repository identity verification. Account pinning is enforced for dashboard reads, diagnostics and completion watches. Ad hoc terminal commands use the existing command policy and model guidance, not a new sandbox.

Compact & Resume preserves the CoS session ID and its durable watches, and includes a bounded snapshot of the exact repository, verified account/repository identity and active run URLs in the handoff. The replacement conversation should inspect existing watches and current branch/PR/commit state rather than dispatching a duplicate build. Full new-user consent, OS-specific credential-store behavior and packaged UI acceptance still require interactive checks; live device initiation and existing private repository access are separate verification results.

### Development target continuity

The project catalog can retain an explicitly selected, live-verified branch, commit, pull request or issue as a development hint. It stores only numeric account/repository IDs, the selected reference, verified branch/head when available and the verification time. New chat instructions and Compact & Resume include the hint with a requirement to recheck live state; this never changes a Git checkout, grants access, or claims an actual active branch. Reconnecting under a different account drops the old hint while retaining the project and its chats. Handoffs do not expose other-account watch IDs.

### Manual acceptance and security boundaries

1. On a disposable OS profile or separate test account, open the project picker without GitHub CLI credentials. Complete the official browser authorization yourself; verify the displayed account, then select a known private test repository. Cancel a second authorization attempt and verify no account change.
2. Add a second authorized account, switch from A to B using the picker, and verify A's selected repository and management controls do not carry over. Reconnect the same repository only when authorized; verify a different numeric repository ID is refused. Sign out the disposable account, verify controls stop, and restore the intended login. The active CLI account is shared with other tools.
3. Select a branch or pull request, start an approved test workflow, register a completion watch, close and reopen CoS, and Compact & Resume while the run is active. Check that the same CoS session receives one completion, including when a queued completion waits for its bound account. Rerun the workflow as a distinct attempt. Confirm that the new chat receives a historical context hint and verifies live state before acting.
4. App-controlled CLI operations serialize account changes and verify identities. An external process switching the shared CLI account away and back between subprocesses cannot be made atomic using stock CLI authentication without extracting credentials. Avoid concurrent external `gh auth switch` during management operations. GitHub itself enforces repository and workflow permissions. The native ChatGPT GitHub connector remains the primary development interface; its credentials are independent.

The app also invalidates local Send authorization proofs on its own account changes and rechecks the catalog immediately before issuing workflow requests or accepting a browser claim. A workflow retry/cancel endpoint operates on the run ID, so an external rerun between the final attempt check and GitHub accepting the POST cannot be made atomic with that API; uncertain responses must be checked in GitHub before another request. Older scoped watches acquire an attempt only from a verified poll before recording completion.

A paused account-scoped completion remains queued independently of ordinary scheduled input and other workflow completions. The exclusive browser claim still serializes actual delivery. Native workflow confirmations show the live-verified workflow path and account login in addition to the exact numeric target.
