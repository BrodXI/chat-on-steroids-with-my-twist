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
