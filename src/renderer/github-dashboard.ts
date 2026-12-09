import type { AppApi } from '../preload/index.js';
import type { LocalProject } from '../shared/projects.js';
import type { GitHubDashboardSection, GitHubDevelopmentContext, GitHubWorkflowAction } from '../shared/github-cli.js';
import { t } from './i18n.js';

const labels: Record<GitHubDashboardSection, string> = {
  branches: 'Branches', commits: 'Commits', pulls: 'Pull requests', issues: 'Issues',
  workflows: 'Workflows', runs: 'Workflow runs', releases: 'Releases'
};
const contextKinds: Partial<Record<GitHubDashboardSection, GitHubDevelopmentContext['kind']>> = {
  branches: 'branch', commits: 'commit', pulls: 'pull', issues: 'issue'
};
const contextLabels: Record<GitHubDevelopmentContext['kind'], string> = {
  branch: 'Branch', commit: 'Commit', pull: 'Pull request', issue: 'Issue'
};
const retryable = new Set(['failure', 'cancelled', 'timed_out', 'startup_failure', 'action_required']);
const cancellable = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
export function initGitHubDashboard(api: Partial<AppApi>, accountId: () => number | undefined) {
  const panel = document.getElementById('githubDashboard') as HTMLDetailsElement;
  const refresh = document.getElementById('githubDashboardRefresh') as HTMLButtonElement;
  const browser = document.getElementById('githubDashboardBrowser') as HTMLButtonElement;
  const status = document.getElementById('githubDashboardStatus')!;
  const content = document.getElementById('githubDashboardContent')!;
  let project: LocalProject | undefined, epoch = 0, busy = false, loadedAccount: number | undefined;
  let contextView: HTMLElement | undefined;
  const accountMatches = () => !!project && accountId() !== undefined &&
    (!(project.githubCli ?? project.githubNative) || (project.githubCli ?? project.githubNative)?.accountId === accountId());
  const canManage = () => accountMatches() && !!project?.githubCli;
  const update = () => {
    const id = accountId();
    if (loadedAccount !== undefined && id !== loadedAccount) {
      ++epoch; loadedAccount = undefined; busy = false; content.replaceChildren(); contextView = undefined; status.textContent = '';
    }
    refresh.disabled = busy || !accountMatches() || !api.githubCliDashboard;
    browser.disabled = !project || !api.githubCliDashboardOpen;
    for (const control of content.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('[data-github-management]'))
      control.disabled = busy || !canManage();
    if ((project?.githubCli ?? project?.githubNative) && id !== undefined && !accountMatches())
      status.textContent = t('GitHub account changed. Reconnect this project to continue.');
    else if (accountMatches() && status.textContent === t('GitHub account changed. Reconnect this project to continue.')) status.textContent = '';
    // Expanding the dashboard is an explicit read request. No periodic dashboard polling.
    if (panel.open && !refresh.disabled && loadedAccount === undefined) void load();
  };
  const open = async (section: GitHubDashboardSection | 'repository', ref?: string) => {
    if (!project || !api.githubCliDashboardOpen) return;
    const version = epoch;
    try {
      const result = await api.githubCliDashboardOpen(project.id, section, ref);
      if (!result.ok && epoch === version) status.textContent = t(result.error);
    } catch { if (epoch === version) status.textContent = t('Could not reach GitHub. Try again.'); }
  };
  const makeButton = (label: string, handler: (button: HTMLButtonElement) => void, management = false) => {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'btn'; button.textContent = t(label);
    if (management) button.dataset.githubManagement = '';
    button.addEventListener('click', () => { if (!button.disabled && button.isConnected) handler(button); });
    return button;
  };
  const runDetails = async (runId: string, target: HTMLElement, includeLog: boolean, button: HTMLButtonElement) => {
    const id = accountId(), selected = project, version = epoch;
    if (!selected || id === undefined || !accountMatches() || !api.githubCliRunDetails) return;
    button.disabled = true; target.textContent = t('Loading…');
    try {
      const result = await api.githubCliRunDetails(selected.id, id, runId, includeLog);
      if (epoch !== version || accountId() !== id || !target.isConnected) return;
      if (!result.ok) { target.textContent = t(result.error); return; }
      const data = result.data;
      target.replaceChildren();
      const summary = document.createElement('p'); summary.textContent = data.conclusion ?? data.status; target.append(summary);
      for (const job of data.jobs) {
        const line = document.createElement('p');
        line.textContent = job.name + ' · ' + (job.conclusion ?? job.status) + (job.failedSteps.length ? ' · ' + job.failedSteps.join(', ') : '');
        target.append(line);
      }
      if (data.moreJobs) target.append(makeButton('Open in browser', () => void open('runs', runId)));
      if (includeLog) {
        const pre = document.createElement('pre'); pre.textContent = data.failedLog ?? t('Unavailable');
        pre.style.maxHeight = '260px'; pre.style.overflow = 'auto'; pre.style.whiteSpace = 'pre-wrap'; target.append(pre);
      }
    } catch { if (epoch === version && target.isConnected) target.textContent = t('Could not reach GitHub. Try again.'); }
    finally { if (epoch === version && button.isConnected) button.disabled = false; }
  };
  const artifacts = async (runId: string, target: HTMLElement, button: HTMLButtonElement) => {
    const id = accountId(), selected = project, version = epoch;
    if (!selected || id === undefined || !canManage() || !api.githubCliRunArtifacts) return;
    button.disabled = true; target.textContent = t('Loading…');
    try {
      const result = await api.githubCliRunArtifacts(selected.id, id, runId);
      if (epoch !== version || accountId() !== id || !target.isConnected) return;
      if (!result.ok) { target.textContent = t(result.error); return; }
      target.replaceChildren();
      if (!result.data.artifacts.length) target.textContent = t('No artifacts');
      for (const artifact of result.data.artifacts) {
        const line = document.createElement('p');
        line.textContent = artifact.name + ' · ' + artifact.sizeBytes.toLocaleString() + ' B' +
          (artifact.expired ? ' · ' + t('Expired') : artifact.expiresAt ? ' · ' + artifact.expiresAt : '');
        target.append(line);
      }
      if (result.data.more) target.append(makeButton('More artifacts in GitHub', () => void open('runs', runId)));
      else if (result.data.artifacts.length) target.append(makeButton('Open in browser', () => void open('runs', runId)));
    } catch { if (epoch === version && target.isConnected) target.textContent = t('Could not reach GitHub. Try again.'); }
    finally { if (epoch === version && button.isConnected) button.disabled = busy || !canManage(); }
  };
  const workflow = async (action: GitHubWorkflowAction) => {
    const id = accountId(), selected = project;
    if (!selected || id === undefined || busy || !canManage() || loadedAccount !== id || !api.githubCliWorkflowAction) return;
    const version = epoch; busy = true; status.textContent = t('Loading…'); update();
    let refreshRequired = true;
    try {
      const result = await api.githubCliWorkflowAction(selected.id, id, action);
      if (epoch !== version || project?.id !== selected.id || accountId() !== id) return;
      if (!result.ok) { status.textContent = t(result.error); return; }
      refreshRequired = result.data.state !== 'cancelled';
      status.textContent = t(refreshRequired ? 'Workflow request accepted. Refresh to check its status.' : 'Workflow request cancelled.');
    } catch {
      if (epoch === version) status.textContent = t('GitHub workflow request could not be confirmed. Refresh before trying again.');
    } finally {
      if (epoch === version) {
        // Never retry automatically, even after a transport error. Remove the potentially stale
        // action buttons until the person deliberately refreshes the actual GitHub state.
        if (refreshRequired) { content.replaceChildren(); contextView = undefined; ++epoch; }
        busy = false; update();
      }
    }
  };
  const renderContext = () => {
    if (!contextView) return;
    contextView.replaceChildren();
    const title = document.createElement('p'); title.textContent = t('Development context');
    const value = project?.githubContext;
    if (value && value.accountId === accountId() && value.repositoryId === project?.githubCli?.repositoryId) {
      title.textContent += ' · ' + t(contextLabels[value.kind]) + ' · ' + value.ref + (value.headSha ? ' · ' + value.headSha.slice(0, 12) : '');
      if (api.githubCliClearContext) contextView.append(title, makeButton('Clear development context', () => void setContext(), true));
      else contextView.append(title);
    } else contextView.append(title);
  };
  const setContext = async (kind?: GitHubDevelopmentContext['kind'], ref?: string) => {
    const id = accountId(), selected = project;
    if (!selected || id === undefined || busy || !canManage() || loadedAccount !== id) return;
    const version = epoch;
    if (kind && ref ? !api.githubCliSetContext : !api.githubCliClearContext) return;
    busy = true; update();
    try {
      const result = kind && ref ? await api.githubCliSetContext!(selected.id, id, kind, ref) : await api.githubCliClearContext!(selected.id, id);
      if (epoch !== version || project?.id !== selected.id || accountId() !== id) return;
      if (!result.ok) { status.textContent = t(result.error); return; }
      project = result.data; renderContext();
    } catch { if (epoch === version) status.textContent = t('Could not reach GitHub. Try again.'); }
    finally { if (epoch === version) { busy = false; update(); } }
  };
  const load = async () => {
    const id = accountId(), selected = project;
    if (!selected || id === undefined || !accountMatches() || busy || !api.githubCliDashboard) return;
    const version = ++epoch; busy = true; loadedAccount = id; content.replaceChildren(); contextView = undefined; status.textContent = t('Loading…'); update();
    try {
      const result = await api.githubCliDashboard(selected.id, id);
      if (epoch !== version || project?.id !== selected.id || accountId() !== id) return;
      if (!result.ok) { status.textContent = t(result.error); return; }
      status.textContent = result.data.repository.name + ' · ' + result.data.repository.defaultBranch + ' · ' + new Date(result.data.checkedAt).toLocaleTimeString();
      if (!selected.githubCli) {
        const hint = document.createElement('p');
        hint.textContent = t('Connect this project to GitHub CLI to enable workflow controls and development context.');
        content.append(hint);
      }
      if (canManage() && (api.githubCliSetContext || api.githubCliClearContext)) {
        contextView = document.createElement('div'); content.append(contextView); renderContext();
      }
      if (result.data.watches?.length) {
        const watched = document.createElement('details'), header = document.createElement('summary');
        header.textContent = t('Completion watches') + ' (' + result.data.watches.length + ')'; watched.append(header);
        for (const watch of result.data.watches) {
          const row = document.createElement('button'); row.type = 'button'; row.className = 'btn chatgpt-sync-choice';
          row.textContent = '#' + watch.runId + ' · ' + (watch.unavailable ? t('Unavailable') : watch.outcome ?? (watch.active ? t('Waiting') : t('Stopped / unknown')));
          row.title = watch.active ? new Date(watch.nextDueAt).toLocaleString() : '';
          row.addEventListener('click', () => void open('runs', watch.runId)); watched.append(row);
        }
        content.append(watched);
      }
      for (const group of result.data.sections) {
        const details = document.createElement('details');
        const summary = document.createElement('summary');
        summary.textContent = t(labels[group.section]) + (group.unavailable ? ' · ' + t('Unavailable') : ' (' + group.rows.length + ')');
        details.append(summary);
        if (group.section === 'runs') details.open = true;
        if (group.unavailable) {
          const error = document.createElement('p'); error.textContent = t('Unavailable'); details.append(error);
        }
        let branchSelect: HTMLSelectElement | undefined;
        if (group.section === 'workflows' && canManage() && api.githubCliWorkflowAction && group.rows.some(row => row.state === 'active')) {
          const label = document.createElement('label'); label.textContent = t('Select branch') + ' ';
          branchSelect = document.createElement('select'); branchSelect.dataset.githubManagement = '';
          const branches = new Set([result.data.repository.defaultBranch,
            ...(result.data.sections.find(section => section.section === 'branches')?.rows.map(row => row.ref) ?? [])]);
          for (const branch of branches) {
            const option = document.createElement('option'); option.value = branch; option.textContent = branch; branchSelect.append(option);
          }
          label.append(branchSelect); details.append(label);
        }
        for (const row of group.rows) {
          const button = document.createElement('button');
          button.type = 'button'; button.className = 'btn chatgpt-sync-choice';
          const title = document.createElement('span'); title.textContent = row.label;
          const detail = document.createElement('small'); detail.textContent = row.detail;
          button.append(title, detail);
          button.addEventListener('click', () => void open(group.section, row.ref));
          details.append(button);
          const contextKind = contextKinds[group.section];
          if (canManage() && contextKind && api.githubCliSetContext)
            details.append(makeButton('Use as development context', () => void setContext(contextKind, row.ref), true));
          if (branchSelect && row.state === 'active') {
            const select = branchSelect;
            details.append(makeButton('Run workflow', () => void workflow({ kind: 'dispatch', workflowId: row.ref, branch: select.value }), true));
          }
          if (group.section === 'runs') {
            if (api.githubCliRunDetails) {
              const output = document.createElement('div'), logOutput = document.createElement('div');
              details.append(makeButton('Details', b => void runDetails(row.ref, output, false, b)), output,
                makeButton('Failed logs', b => void runDetails(row.ref, logOutput, true, b)), logOutput);
            }
            if (canManage() && api.githubCliRunArtifacts) {
              const output = document.createElement('div');
              details.append(makeButton('Artifacts', b => void artifacts(row.ref, output, b), true), output);
            }
            if (canManage() && api.githubCliWorkflowAction && row.runAttempt) {
              const runAttempt = row.runAttempt;
              if (row.status === 'completed' && row.conclusion && retryable.has(row.conclusion))
                details.append(makeButton('Retry failed jobs', () => void workflow({ kind: 'retry_failed', runId: row.ref, runAttempt }), true));
              else if (row.status && cancellable.has(row.status) && row.conclusion === null)
                details.append(makeButton('Cancel run', () => void workflow({ kind: 'cancel_run', runId: row.ref, runAttempt }), true));
            }
          }
        }
        content.append(details);
      }
    } catch { if (epoch === version) status.textContent = t('Could not reach GitHub. Try again.'); }
    finally { if (epoch === version) { busy = false; update(); } }
  };
  refresh.addEventListener('click', () => void load());
  browser.addEventListener('click', () => void open('repository'));
  panel.addEventListener('toggle', update);
  return {
    update,
    show(value?: LocalProject) {
      ++epoch; project = value; busy = false; loadedAccount = undefined; contextView = undefined;
      panel.hidden = !value; panel.open = false; status.textContent = ''; content.replaceChildren(); update();
    }
  };
}
