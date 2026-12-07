/** Non-secret GitHub metadata safe for the renderer and project catalog. */
export interface GitHubAccountView { login: string; accountId: number; kind: 'app' | 'pat' }
export interface GitHubRepoChoice { id: number; name: string; url: string; private: boolean; defaultBranch: string }
/** New explicit links grant both capabilities; legacy restricted grants remain until re-linked. */
export interface GitHubNativeBinding { accountId: number; repositoryId: number; write: boolean; actions: boolean }
