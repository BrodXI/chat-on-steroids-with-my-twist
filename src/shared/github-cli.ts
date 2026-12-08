/** Non-secret account and repository identity; GitHub CLI owns authentication. */
export interface GitHubCliAccount { accountId: number; login: string }
export interface GitHubCliSavedAccount { login: string; active: boolean }
export type GitHubCliStatus =
  | { state: 'missing' | 'signed-out' | 'unavailable'; accounts: GitHubCliSavedAccount[] }
  | { state: 'ready'; account: GitHubCliAccount; accounts: GitHubCliSavedAccount[] };
export type GitHubCliLogin =
  | { state: 'pending'; attemptId: string; userCode: string | null }
  | { state: 'finished'; status: GitHubCliStatus }
  | { state: 'failed' };
export interface GitHubCliBinding { accountId: number; repositoryId: number }
export interface GitHubCliRepoPage { repositories: import('./github-native.js').GitHubRepoChoice[]; hasMore: boolean }

export type GitHubDashboardSection = 'branches' | 'commits' | 'pulls' | 'issues' | 'workflows' | 'runs' | 'releases';
export interface GitHubDashboardRow {
  label: string; detail: string; ref: string;
  state?: string; status?: string; conclusion?: string | null; runAttempt?: number;
}
export type GitHubWorkflowAction =
  | { kind: 'dispatch'; workflowId: string; branch: string }
  | { kind: 'retry_failed' | 'cancel_run'; runId: string; runAttempt: number };
export type GitHubWorkflowActionResult = { state: 'accepted' | 'cancelled' };
export interface GitHubRunArtifact {
  id: number; name: string; sizeBytes: number; expired: boolean; expiresAt: string | null;
}
export interface GitHubRunArtifacts { artifacts: GitHubRunArtifact[]; more: boolean }
export type GitHubDevelopmentContext = {
  accountId: number; repositoryId: number; kind: 'branch' | 'commit' | 'pull' | 'issue';
  ref: string; headSha?: string; branch?: string; verifiedAt: number;
};
export interface GitHubDashboardGroup { section: GitHubDashboardSection; rows: GitHubDashboardRow[]; unavailable: boolean }
export interface GitHubCliDashboard {
  repository: import('./github-native.js').GitHubRepoChoice;
  sections: GitHubDashboardGroup[];
  checkedAt: number;
}

export interface GitHubProjectWatch {
  runId: string; sessionId: string; active: boolean; nextDueAt: number; outcome: string | null; unavailable: boolean;
}
export interface GitHubProjectDashboard extends GitHubCliDashboard { watches: GitHubProjectWatch[] }
export interface GitHubRunDiagnostics {
  status: string; conclusion: string | null;
  jobs: { id: number; name: string; status: string; conclusion: string | null; failedSteps: string[] }[];
  moreJobs: boolean;
  failedLog: string | null;
}
