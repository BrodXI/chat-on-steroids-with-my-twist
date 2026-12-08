import type { AppApi } from '../preload/index.js';
import type { LocalProject } from '../shared/projects.js';
import type { GitHubDashboardSection } from '../shared/github-cli.js';
import { t } from './i18n.js';

const labels: Record<GitHubDashboardSection, string> = {
  branches: 'Branches', commits: 'Commits', pulls: 'Pull requests', issues: 'Issues',
  workflows: 'Workflows', runs: 'Workflow runs', releases: 'Releases'
};
export function initGitHubDashboard(api: Partial<AppApi>, accountId: () => number | undefined) {
  const panel = document.getElementById('githubDashboard') as HTMLDetailsElement;
  const refresh = document.getElementById('githubDashboardRefresh') as HTMLButtonElement;
  const browser = document.getElementById('githubDashboardBrowser') as HTMLButtonElement;
  const status = document.getElementById('githubDashboardStatus')!;
  const content = document.getElementById('githubDashboardContent')!;
  let project: LocalProject | undefined, epoch = 0, busy = false, loadedAccount: number | undefined;
  const update = () => {
    const id = accountId();
    if (loadedAccount !== undefined && id !== loadedAccount) {
      ++epoch; loadedAccount = undefined; busy = false; content.replaceChildren(); status.textContent = '';
    }
    refresh.disabled = busy || !project || id === undefined || !api.githubCliDashboard;
    browser.disabled = !project || !api.githubCliDashboardOpen;
  };
  const open = async (section: GitHubDashboardSection | 'repository', ref?: string) => {
    if (!project || !api.githubCliDashboardOpen) return;
    const version = epoch;
    try {
      const result = await api.githubCliDashboardOpen(project.id, section, ref);
      if (!result.ok && epoch === version) status.textContent = t(result.error);
    } catch { if (epoch === version) status.textContent = t('Could not reach GitHub. Try again.'); }
  };
  const runDetails = async (runId: string, target: HTMLElement, includeLog: boolean, button: HTMLButtonElement) => {
    const id = accountId(), selected = project, version = epoch;
    if (!selected || id === undefined || !api.githubCliRunDetails || button.disabled) return;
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
      if (data.moreJobs) { const note = document.createElement('p'); note.textContent = t('Open in browser'); target.append(note); }
      if (includeLog) {
        const pre = document.createElement('pre'); pre.textContent = data.failedLog ?? t('Unavailable');
        pre.style.maxHeight = '260px'; pre.style.overflow = 'auto'; pre.style.whiteSpace = 'pre-wrap'; target.append(pre);
      }
    } catch { if (epoch === version) target.textContent = t('Could not reach GitHub. Try again.'); }
    finally { if (epoch === version) button.disabled = false; }
  };
  const load = async () => {
    const id = accountId(), selected = project;
    if (!selected || id === undefined || busy || !api.githubCliDashboard) return;
    const version = ++epoch; busy = true; loadedAccount = id; content.replaceChildren(); status.textContent = t('Loading…'); update();
    try {
      const result = await api.githubCliDashboard(selected.id, id);
      if (epoch !== version || project?.id !== selected.id || accountId() !== id) return;
      if (!result.ok) { status.textContent = t(result.error); return; }
      status.textContent = result.data.repository.name + ' · ' + result.data.repository.defaultBranch + ' · ' + new Date(result.data.checkedAt).toLocaleTimeString();
      if (result.data.watches?.length) {
        const watched = document.createElement('details'), header = document.createElement('summary');
        header.textContent = t('Completion watches') + ' (' + result.data.watches.length + ')'; watched.append(header);
        for (const watch of result.data.watches) {
          const row = document.createElement('button'); row.type = 'button'; row.className = 'btn chatgpt-sync-choice';
          row.textContent = '#' + watch.runId + ' · ' + (watch.unavailable ? t('Unavailable') : watch.outcome ?? (watch.active ? t('Waiting') : t('Completed')));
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
          const error = document.createElement('p'); error.textContent = t('Could not reach GitHub. Try again.'); details.append(error);
        }
        for (const row of group.rows) {
          const button = document.createElement('button');
          button.type = 'button'; button.className = 'btn chatgpt-sync-choice';
          const title = document.createElement('span'); title.textContent = row.label;
          const detail = document.createElement('small'); detail.textContent = row.detail;
          button.append(title, detail);
          button.addEventListener('click', () => void open(group.section, row.ref));
          details.append(button);
          if (group.section === 'runs' && api.githubCliRunDetails) {
            const inspect = document.createElement('button'); inspect.type = 'button'; inspect.className = 'btn'; inspect.textContent = t('Details');
            const logs = document.createElement('button'); logs.type = 'button'; logs.className = 'btn'; logs.textContent = t('Failed logs');
            const output = document.createElement('div'), logOutput = document.createElement('div');
            inspect.addEventListener('click', () => void runDetails(row.ref, output, false, inspect));
            logs.addEventListener('click', () => void runDetails(row.ref, logOutput, true, logs));
            details.append(inspect, output, logs, logOutput);
          }
        }
        content.append(details);
      }
    } catch { if (epoch === version) status.textContent = t('Could not reach GitHub. Try again.'); }
    finally { if (epoch === version) { busy = false; update(); } }
  };
  refresh.addEventListener('click', () => void load());
  browser.addEventListener('click', () => void open('repository'));
  return {
    update,
    show(value?: LocalProject) {
      ++epoch; project = value; busy = false; loadedAccount = undefined;
      panel.hidden = !value; panel.open = false; status.textContent = ''; content.replaceChildren(); update();
    }
  };
}
