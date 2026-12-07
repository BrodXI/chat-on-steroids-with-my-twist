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
  const load = async () => {
    const id = accountId(), selected = project;
    if (!selected || id === undefined || busy || !api.githubCliDashboard) return;
    const version = ++epoch; busy = true; loadedAccount = id; content.replaceChildren(); status.textContent = t('Loading…'); update();
    try {
      const result = await api.githubCliDashboard(selected.id, id);
      if (epoch !== version || project?.id !== selected.id || accountId() !== id) return;
      if (!result.ok) { status.textContent = t(result.error); return; }
      status.textContent = result.data.repository.name + ' · ' + result.data.repository.defaultBranch + ' · ' + new Date(result.data.checkedAt).toLocaleTimeString();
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
