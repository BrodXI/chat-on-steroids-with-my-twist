import { z } from 'zod';
import { nativeGitHubRepository } from '../github-native.js';
import { githubCli } from '../github-cli.js';
import { fail, failIdentity, guard, ok, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { sha, positive, branch, workBranch, safeEditPath, githubScope, githubMutationScope, recheckGitHubScope } from './github-scope.js';

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('branch'), branch: workBranch, commit: sha }).strict(),
  z.object({ action: z.literal('commit'), branch: workBranch, expectedHead: sha, message: z.string().trim().min(1).max(500),
    files: z.array(z.object({ path: safeEditPath, content: z.string().max(100_000) }).strict()).min(1).max(20) }).strict(),
  z.object({ action: z.literal('pull'), branch: workBranch, title: z.string().trim().min(1).max(200),
    body: z.string().max(12000).default('') }).strict(),
  z.object({ action: z.literal('dispatch'), workflowId: positive, ref: branch,
    inputs: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/), z.string().max(1000)).default({}) }).strict(),
  z.object({ action: z.literal('retry_failed'), id: positive }).strict(),
  z.object({ action: z.literal('cancel_run'), id: positive }).strict()
]);

export function registerNativeGitHubWrite(reg: SurfaceRegistrar): void {
  reg.register('github_write', toolDeclaration('github_write', () => ({
    description: 'GitHub mutations for the current verified CoS repository, with user task authorization. CLI-bound projects support dispatch without custom inputs, retry_failed and cancel_run; use the primary connected ChatGPT GitHub tool for content changes. Matching legacy native credentials retain the following operations. branch creates an isolated cos/ branch; commit atomically adds/edits up to 20 UTF-8 files with expectedHead (never force); pull creates a draft PR to default branch; dispatch, retry_failed and cancel_run manage workflows. Re-link legacy restricted projects if required. No merges, deletion, workflow edits, or release publication. Never blindly retry ambiguous writes.',
    inputSchema: schema, annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  })), input => guard('github_write', async () => {
    const permission = input.action === 'dispatch' || input.action === 'retry_failed' || input.action === 'cancel_run' ? 'actions' : 'write';
    const selected = await githubScope(reg.sessionToolsLive, reg.ctx.readOnly, permission);
    if (!selected) return failIdentity('A proven current CoS chat is required for native GitHub access.');
    if (selected.provider === 'cli') {
      const revision = githubCli.authorityRevision;
      const revalidate = async () => {
        await recheckGitHubScope(reg.sessionToolsLive, reg.ctx.readOnly, permission, selected);
        if (githubCli.authorityRevision !== revision)
          throw new Error('GitHub account changed. Inspect repository state before retrying.');
      };
      if (input.action === 'dispatch') {
        if (Object.keys(input.inputs).length) return fail('CLI workflow dispatch does not support custom inputs. Use the connected ChatGPT GitHub tool or GitHub browser.');
        await githubCli.workflowAction(selected.url, selected.binding,
          { kind: 'dispatch', workflowId: String(input.workflowId), branch: input.ref }, revalidate);
        return ok(JSON.stringify({ accepted: true, note: 'List runs to identify the exact new workflow run; acceptance is not completion.' }));
      }
      if (input.action === 'retry_failed' || input.action === 'cancel_run') {
        const runId = String(input.id);
        const observed = await githubCli.inspectRun(selected.url, selected.binding, runId);
        if (!observed.runAttempt) return fail('GitHub did not verify the workflow run attempt. Refresh and try again.');
        await githubCli.workflowAction(selected.url, selected.binding,
          { kind: input.action, runId, runAttempt: observed.runAttempt }, revalidate);
        return ok(input.action === 'retry_failed' ? 'Retry accepted. Inspect the run before claiming success.' :
          'Cancellation requested. Inspect the run for its final status.');
      }
      return fail('Use the connected GitHub tool/plugin in ChatGPT for branch, commit and pull request operations on CLI-bound projects.');
    }
    const repo = await nativeGitHubRepository(selected.url, selected.binding);
    const live = () => githubMutationScope(reg.sessionToolsLive, reg.ctx.readOnly, permission, selected);
    if ('branch' in input && input.branch === repo.info.defaultBranch) return fail('V1 never writes to the default branch.');
    switch (input.action) {
      case 'branch': {
        const result = await (await live()).mutate('/git/refs', z.object({ ref: z.string(), object: z.object({ sha }) }), 'POST',
          { ref: 'refs/heads/' + input.branch, sha: input.commit });
        return ok(JSON.stringify(result));
      }
      case 'commit': {
        if (new Set(input.files.map(file => file.path)).size !== input.files.length) return fail('Duplicate file paths.');
        if (input.files.reduce((n, file) => n + Buffer.byteLength(file.content, 'utf8'), 0) > 500_000)
          return fail('A commit is limited to 500 KB of UTF-8 text.');
        return ok(JSON.stringify(await (await live()).commit(input.branch, input.expectedHead, input.message, input.files)));
      }
      case 'pull': {
        const result = await (await live()).mutate('/pulls', z.object({ number: positive, html_url: z.string(), draft: z.boolean() }), 'POST',
          { head: input.branch, base: repo.info.defaultBranch, title: input.title, body: input.body, draft: true });
        return ok(JSON.stringify(result));
      }
      case 'dispatch': {
        if (Object.keys(input.inputs).length > 25) return fail('Too many workflow inputs.');
        const result = await (await live()).mutate('/actions/workflows/' + input.workflowId + '/dispatches', z.unknown(), 'POST',
          { ref: input.ref, inputs: input.inputs }, 'actions');
        return ok(JSON.stringify({ accepted: true, result, note: 'List runs to identify the exact new workflow run; acceptance is not completion.' }));
      }
      case 'retry_failed':
        await (await live()).mutate('/actions/runs/' + input.id + '/rerun-failed-jobs', z.unknown(), 'POST', {}, 'actions');
        return ok('Retry accepted. Inspect the run before claiming success.');
      case 'cancel_run':
        await (await live()).mutate('/actions/runs/' + input.id + '/cancel', z.unknown(), 'POST', {}, 'actions');
        return ok('Cancellation requested. Inspect the run for its final status.');
    }
  }));
}
