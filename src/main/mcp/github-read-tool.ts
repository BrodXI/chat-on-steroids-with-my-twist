import { z } from 'zod';
import { fail, failIdentity, guard, ok, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { sha, positive, page, branch, filePath, githubScope, githubReadRepository } from './github-scope.js';

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('info') }).strict(),
  z.object({ action: z.literal('branches'), page }).strict(),
  z.object({ action: z.literal('head'), branch }).strict(),
  z.object({ action: z.literal('tree'), commit: sha, prefix: z.string().max(1000).optional(), offset: z.number().int().min(0).max(100000).default(0) }).strict(),
  z.object({ action: z.literal('read'), commit: sha, path: filePath }).strict(),
  z.object({ action: z.literal('pulls'), page }).strict(),
  z.object({ action: z.literal('issues'), page }).strict(),
  z.object({ action: z.literal('workflows'), page }).strict(),
  z.object({ action: z.literal('runs'), page, branch: branch.optional() }).strict(),
  z.object({ action: z.literal('run'), id: positive }).strict(),
  z.object({ action: z.literal('jobs'), id: positive, page }).strict(),
  z.object({ action: z.literal('artifacts'), id: positive, page }).strict(),
  z.object({ action: z.literal('releases'), page }).strict()
]);
const shaView = z.object({ sha });
const headView = z.object({ name: z.string(), commit: shaView });
const issueView = z.object({ number: positive, title: z.string(), state: z.string(), html_url: z.string(),
  updated_at: z.string().optional(), pull_request: z.unknown().optional() });
const pullView = z.object({ number: positive, title: z.string(), state: z.string(), html_url: z.string(),
  draft: z.boolean().optional(), head: z.object({ ref: z.string(), sha }), base: z.object({ ref: z.string() }) });
const runView = z.object({ id: positive, name: z.string().nullable().optional(), status: z.string().nullable(),
  conclusion: z.string().nullable(), html_url: z.string(), head_sha: sha, head_branch: z.string().nullable(),
  workflow_id: positive, run_attempt: positive.optional(), created_at: z.string().optional() });
const perPage = (n: number) => 'per_page=25&page=' + n;
function output(data: unknown) {
  const result = JSON.stringify(data);
  return result.length > 160_000 ? fail('GitHub result is too large. Narrow the query or read a smaller file.') : ok(result);
}

export function registerNativeGitHubRead(reg: SurfaceRegistrar): void {
  reg.register('github_read', toolDeclaration('github_read', () => ({
    description: 'GitHub reads through the verified CLI or legacy native binding of the current GitHub-only CoS project. No local checkout. info, branches, head, tree and read (commit-pinned), pulls, issues, workflows, runs, run, jobs, artifacts, releases. Start with info/head; tree accepts prefix and offset. Use exact returned commit SHA. Connect/re-authorize in the repository picker if unavailable.',
    inputSchema: schema, annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  })), input => guard('github_read', async () => {
    const selected = await githubScope(reg.sessionToolsLive, reg.ctx.readOnly);
    if (!selected) return failIdentity('A proven current CoS chat is required for native GitHub access.');
    const repo = await githubReadRepository(reg.sessionToolsLive, reg.ctx.readOnly, selected);
    switch (input.action) {
      case 'info': return output(repo.info);
      case 'branches': return output(await repo.get('/branches?' + perPage(input.page), z.array(headView)));
      case 'head': return output(await repo.get('/branches/' + encodeURIComponent(input.branch), headView));
      case 'tree': {
        const commit = await repo.get('/git/commits/' + input.commit, z.object({ sha, tree: shaView }));
        const tree = await repo.get('/git/trees/' + commit.tree.sha + '?recursive=1',
          z.object({ truncated: z.boolean(), tree: z.array(z.object({ path: z.string(), type: z.string(), sha, size: z.number().optional() })) }));
        const rows = tree.tree.filter(row => !input.prefix || row.path.startsWith(input.prefix));
        const entries = rows.slice(input.offset, input.offset + 250);
        return output({ commit: input.commit, entries, nextOffset: input.offset + entries.length < rows.length ? input.offset + entries.length : null, truncated: tree.truncated });
      }
      case 'read': {
        const result = await repo.get('/contents/' + input.path.split('/').map(encodeURIComponent).join('/') + '?ref=' + input.commit,
          z.object({ type: z.literal('file'), sha, size: z.number(), encoding: z.literal('base64'), content: z.string() }));
        if (result.size > 100_000) return fail('File exceeds the 100 KB native text limit.');
        const buffer = Buffer.from(result.content, 'base64');
        if (buffer.length !== result.size) return fail('GitHub returned incomplete file data.');
        let content: string;
        try { content = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
        catch { return fail('Only UTF-8 text files are supported.'); }
        if (content.includes('\0')) return fail('Binary files are not supported.');
        return output({ path: input.path, commit: input.commit, sha: result.sha, content });
      }
      case 'pulls': return output(await repo.get('/pulls?state=all&' + perPage(input.page), z.array(pullView)));
      case 'issues': return output((await repo.get('/issues?state=all&' + perPage(input.page), z.array(issueView))).filter(row => !row.pull_request));
      case 'workflows': return output(await repo.get('/actions/workflows?' + perPage(input.page),
        z.object({ total_count: z.number(), workflows: z.array(z.object({ id: positive, name: z.string(), path: z.string(), state: z.string(), html_url: z.string() })) })));
      case 'runs': return output(await repo.get('/actions/runs?' + perPage(input.page) + (input.branch ? '&branch=' + encodeURIComponent(input.branch) : ''),
        z.object({ total_count: z.number(), workflow_runs: z.array(runView) })));
      case 'run': return output(await repo.get('/actions/runs/' + input.id, runView));
      case 'jobs': return output(await repo.get('/actions/runs/' + input.id + '/jobs?' + perPage(input.page),
        z.object({ total_count: z.number(), jobs: z.array(z.object({ id: positive, name: z.string(), status: z.string(), conclusion: z.string().nullable(),
          html_url: z.string(), steps: z.array(z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() })).optional() })) })));
      case 'artifacts': return output(await repo.get('/actions/runs/' + input.id + '/artifacts?' + perPage(input.page),
        z.object({ total_count: z.number(), artifacts: z.array(z.object({ id: positive, name: z.string(), size_in_bytes: z.number(), expired: z.boolean() })) })));
      case 'releases': return output(await repo.get('/releases?' + perPage(input.page),
        z.array(z.object({ tag_name: z.string(), name: z.string().nullable(), draft: z.boolean(), prerelease: z.boolean(), html_url: z.string(),
          assets: z.array(z.object({ name: z.string(), size: z.number(), browser_download_url: z.string() })) }))));
    }
  }));
}
