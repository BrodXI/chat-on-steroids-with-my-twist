import { dialog, shell } from 'electron';
import { currentCaller } from './call-context.js';
import { fail, guard, ok, type SurfaceRegistrar } from './kernel.js';
import { toolDeclaration } from './tool-declarations.js';
import { cosInspectSchema, cosManageSchema, pluginInventory, projectView, skillInventory, skillBodyPage } from './cos-management-contract.js';
import { getConfig } from '../config.js';
import { mainText } from '../main-texts.js';
import { APP_VERSION } from '../version.js';
import { pluginManager } from '../plugins/manager.js';
import { rearmPluginRefresh } from '../plugin-refresh.js';
import { requestWorkspacePluginRefresh, workspacePluginRefreshSteps } from '../workspace-plugin-refresh.js';
import { listManagedSkills, readSkill, removeSkill, setManagedSkillEnabled } from '../skills.js';
import { checkGitHubSkillUpdates, importGitHubSkill, updateGitHubSkill } from '../skill-github.js';
import { parseGitHubSkillUrl } from '../../shared/skills.js';
import { addProject, addGitHubProject, createChatgptProjectFor, getProject, renameGitHubProject, setProjectColor } from '../projects.js';
import { githubCli } from '../github-cli.js';
import { parseGitHubRepository } from '../github-project.js';
import { resolvePath } from '../sandbox.js';
import { conversationAttachment, renameSession } from '../session/store.js';
import { notifyChanged } from '../session/recorder.js';
import { foldCase, queryTerms, snippetFor } from '../session/search.js';
import type { ControlApiEvents } from '../../shared/control-api.js';
import { readSession, readSessionList } from '../session/read-model.js';
import { conversationAccessRefusal } from '../session/conversation-access.js';
import { actionsAllowed, sendControlInput } from '../control-actions.js';
import { projectInput, projectSession, projectLive, selectInputs, serveRead } from '../control-reads.js';
import { automaticSendKind, deliveryProof, listInputs } from '../session/input.js';
import { cancelDesktopInput } from '../session/start-input.js';
import { getStatus } from '../connection.js';
import { bridgeStatus, stopSessionTurn } from '../bridge.js';
import { updateStatus } from '../update.js';
import { redactSecretText } from '../redaction.js';

const normal = (origin?: { kind: string } | null) => origin?.kind !== 'worker' && origin?.kind !== 'helper';
function response(value: unknown) {
  const text = redactSecretText(JSON.stringify(value));
  return text.length > 48_000 ? fail('Result is too large. Narrow the request.') : ok(text);
}

/** The opt-in is checked live; no model argument grants app authority. A worker
 * cannot inherit global plugin administration from its prime. */
async function owner(reg: SurfaceRegistrar, write = false) {
  const config = getConfig();
  if (config.mcp.manageCos !== true || !reg.sessionToolsLive || !config.sessions.record)
    throw new Error('CoS management is off. Enable Let GPT manage CoS in Settings.');
  if (write && (reg.ctx.readOnly || config.readOnly)) throw new Error('READ_ONLY: CoS management changes are disabled.');
  const { sessionId, conversationId, setupProfileId } = currentCaller();
  if (!sessionId || !conversationId ||
      (setupProfileId && setupProfileId !== (config.tunnel.profileId ?? 'default')) ||
      await conversationAttachment(conversationId, sessionId) !== 'current')
    throw new Error('Exact current chat identity is required for CoS management.');
  const session = await readSession(sessionId);
  if (!session || !normal(session.origin) || await conversationAccessRefusal(conversationId))
    throw new Error('Only a permitted ordinary CoS chat can manage the app.');
  const live = getConfig();
  if (live.mcp.manageCos !== true || !live.sessions.record || (write && live.readOnly) ||
      (setupProfileId && setupProfileId !== (live.tunnel.profileId ?? 'default')) ||
      await conversationAttachment(conversationId, sessionId) !== 'current')
    throw new Error('CoS management authority changed.');
  return session;
}

/** V1 deliberately does not treat a different project's journal as ambient context.
 * The ungrouped case is self-only, not access to every ungrouped recording. */
async function target(reg: SurfaceRegistrar, id: string, write = false) {
  const source = await owner(reg, write);
  const chat = await readSession(id);
  if (!chat || !chat.conversationId || !normal(chat.origin) ||
      (chat.id !== source.id && (!source.projectId || chat.projectId !== source.projectId)) ||
      await conversationAccessRefusal(chat.conversationId))
    throw new Error('Chat is unavailable or outside this chat’s CoS project.');
  const current = await owner(reg, write);
  if (source.id !== current.id || source.projectId !== current.projectId)
    throw new Error('The source project changed.');
  const live = await readSession(id);
  if (!live || live.conversationId !== chat.conversationId || live.projectId !== chat.projectId || !normal(live.origin) ||
      await conversationAttachment(chat.conversationId, id) !== 'current' || await conversationAccessRefusal(chat.conversationId))
    throw new Error('The target chat changed. Inspect again.');
  return live;
}

async function confirmation(title: string, detail: string) {
  const result = await dialog.showMessageBox({ type: 'question', title: mainText('CoS management'),
    message: title, detail, buttons: [mainText('Cancel'), mainText('Confirm')], defaultId: 0, cancelId: 0, noLink: true });
  if (result.response !== 1) throw new Error('Cancelled by the user. No requested operation was started.');
}

let mutations: Promise<unknown> = Promise.resolve();
function serial<T>(work: () => Promise<T>): Promise<T> {
  const next = mutations.then(work, work);
  mutations = next.catch(() => undefined);
  return next;
}

export function registerCosManagement(reg: SurfaceRegistrar): void {
  reg.register('cos_inspect', toolDeclaration('cos_inspect', () => ({
    description: 'Inspect CoS: status, plugins and catalog, plugin tool metadata, managed skills, current project, same-project chats, redacted transcript pages, live turn state, input receipts, and observed models. Requires user-enabled CoS management and an exact ordinary chat. No credentials or other-project history.',
    inputSchema: cosInspectSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  })), input => guard('cos_inspect', async () => {
    const source = await owner(reg);
    let result: unknown;
    switch (input.action) {
      case 'status': result = { version: APP_VERSION, sessionId: source.id, projectId: source.projectId ?? null,
        readOnly: getConfig().readOnly, chatActions: actionsAllowed(), refresh: await workspacePluginRefreshSteps() }; break;
      case 'health': {
        const connection = getStatus(), bridge = await bridgeStatus(), update = updateStatus();
        result = {
          version: APP_VERSION,
          connection: { state: connection.state, lastRequestAt: connection.lastRequestAt, lastToolCallAt: connection.lastToolCallAt,
            surfaces: connection.surfaces.map(s => ({ id: s.id, state: s.state, available: s.available, toolCount: s.tools.length })) },
          browser: { running: bridge.running, paired: bridge.paired, present: bridge.present, lastSeenAt: bridge.lastSeenAt,
            extensionVersion: bridge.extensionVersion, hasError: !!bridge.error },
          update: { current: update.current, latest: update.latest, stage: update.stage, checkedAt: update.checkedAt, hasError: !!update.error }
        };
        break;
      }
      case 'plugins': result = pluginInventory(pluginManager.snapshot()); break;
      case 'plugin': {
        const p = pluginManager.snapshot().plugins.find(row => row.id === input.id);
        if (!p) return fail('Plugin not found.');
        const tools = p.tools.slice(input.offset, input.offset + 50).map(t => ({ name: t.name, exposedName: t.exposedName, enabled: t.enabled, published: t.published === true }));
        result = { id: p.id, status: p.status, enabled: p.enabled, tools,
          total: p.tools.length, nextOffset: input.offset + tools.length < p.tools.length ? input.offset + tools.length : null }; break;
      }
      case 'skills': result = skillInventory(await listManagedSkills(), input.offset); break;
      case 'skill_read': {
        const document = await readSkill(input.id);
        result = { id: input.id, name: document.summary.name,
          ...skillBodyPage(document.text, input.offset, input.revision) };
        break;
      }
      case 'skill_check': {
        const rows = await checkGitHubSkillUpdates(input.id);
        const row = rows.find(row => row.id === input.id);
        result = row ? { id: row.id, revision: row.originRevision, state: row.state, checkedAt: row.checkedAt } : { id: input.id, state: 'unknown' };
        break;
      }
      case 'projects': {
        const project = source.projectId ? await getProject(source.projectId) : null;
        result = { current: project ? projectView(project) : null }; break;
      }
      case 'chats': {
        const terms = input.query ? queryTerms(input.query) : [];
        const matches = (title: string) => terms.every(term => foldCase(title).includes(term));
        if (!source.projectId) {
          const item = projectSession(source);
          result = { sessions: matches(item.title) ? [item] : [], nextCursor: null }; break;
        }
        const page = await readSessionList({ projectId: source.projectId, cursor: input.cursor, limit: input.limit });
        const sessions = [];
        for (const chat of page.sessions) {
          if (chat.projectId !== source.projectId || !chat.conversationId || !normal(chat.origin) ||
              await conversationAccessRefusal(chat.conversationId) || await conversationAttachment(chat.conversationId, chat.id) !== 'current') continue;
          const item = projectSession(chat);
          if (matches(item.title)) sessions.push(item);
        }
        result = { sessions, nextCursor: page.nextCursor }; break;
      }
      case 'chat': {
        const before = await target(reg, input.sessionId);
        const params = new URLSearchParams({ limit: String(input.limit), kinds: 'user_message,assistant_message' });
        if (input.before !== undefined) params.set('before', String(input.before));
        result = await serveRead('/v1/sessions/' + input.sessionId + '/events', params);
        const after = await target(reg, input.sessionId);
        if (after.conversationId !== before.conversationId || after.projectId !== before.projectId)
          return fail('The target chat changed. Inspect again.');
        break;
      }
      case 'chat_find': {
        const before = await target(reg, input.sessionId);
        const scan = 100;
        const page = await serveRead('/v1/sessions/' + input.sessionId + '/events',
          new URLSearchParams({ from: String(input.from), limit: String(scan), kinds: 'user_message,assistant_message' })) as ControlApiEvents;
        const terms = queryTerms(input.query);
        const matches = [];
        let nextFrom = input.from, scanned = 0, clipped = false;
        // The read owner pages by sequence before applying presentation chronology.
        // Advance only through examined rows if the match cap stops us early.
        for (const event of [...page.events].sort((a, b) => a.seq - b.seq)) {
          scanned++; nextFrom = Math.max(nextFrom, event.seq + 1);
          const body = event.message;
          if (!body) { clipped ||= event.unreadable === true; continue; }
          clipped ||= body.truncated;
          const lower = foldCase(body.text);
          if (!terms.every(term => lower.includes(term))) continue;
          matches.push({ seq: event.seq, position: event.position, kind: event.kind, messageId: event.messageId ?? null,
            snippet: snippetFor(body.text, lower, terms)?.text ?? '', truncated: body.truncated });
          if (matches.length >= input.limit) break;
        }
        const after = await target(reg, input.sessionId);
        if (after.conversationId !== before.conversationId || after.projectId !== before.projectId)
          return fail('The target chat changed. Inspect again.');
        result = { sessionId: before.id, matches, scanned, clipped,
          nextFrom: scanned < page.events.length || page.events.length === scan ? nextFrom : null };
        break;
      }
      case 'chat_live': {
        const before = await target(reg, input.sessionId);
        result = await serveRead('/v1/sessions/' + input.sessionId, new URLSearchParams({ live: '1' }));
        const after = await target(reg, input.sessionId);
        if (after.conversationId !== before.conversationId || after.projectId !== before.projectId)
          return fail('The target chat changed. Inspect again.');
        break;
      }
      case 'chat_inputs': {
        const before = await target(reg, input.sessionId);
        const selected = selectInputs((await listInputs()).filter(row => row.sessionId === before.id), { limit: input.limit });
        const after = await target(reg, input.sessionId);
        if (after.conversationId !== before.conversationId || after.projectId !== before.projectId)
          return fail('The target chat changed. Inspect again.');
        result = { total: selected.total, inputs: selected.rows.map(row => {
          const p = projectInput(row);
          return { id: p.id, sessionId: p.sessionId, state: p.state, delivery: p.delivery, dueAt: p.dueAt };
        }) };
        break;
      }
      case 'models': result = await serveRead('/v1/models', new URLSearchParams()); break;
      case 'receipt': {
        const row = (await listInputs()).find(r => r.id === input.id && r.purpose !== 'decision');
        if (!row?.sessionId) return fail('Receipt not found or chat is not yet recorded.');
        await target(reg, row.sessionId);
        const p = projectInput(row);
        result = { id: p.id, sessionId: p.sessionId, state: p.state, delivery: p.delivery,
          deliveredSessionId: p.deliveredSessionId }; break;
      }
    }
    const current = await owner(reg);
    if (current.projectId !== source.projectId) return fail('The project changed before inspection completed.');
    return response(result);
  }));

  reg.register('cos_manage', toolDeclaration('cos_manage', () => ({
    description: 'Manage CoS through its existing owners: catalog plugin install, restart/update/remove/enable, connector refresh, managed skill refresh/enable/import/update/remove, create chat or send to a same-project chat, add project from approved folder or verified GitHub repository, request native project for current project. Supply a fresh lowercase UUID for a new chat/message, reuse it only to reconcile that exact input. Chat sends/cancellation require Local control API actions; optional selection uses observed models and effort. Native confirmation protects installations, removals and updates. No raw commands, credentials, root grants, or permission changes.',
    inputSchema: cosManageSchema,
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  })), input => guard('cos_manage', () => serial(async () => {
    const source = await owner(reg, true);
    const stillOwner = async () => {
      const current = await owner(reg, true);
      if (source.id !== current.id || source.projectId !== current.projectId) throw new Error('The source project changed.');
      return current;
    };
    const plugin = (id: string) => {
      const row = pluginManager.snapshot().plugins.find(p => p.id === id);
      if (!row) throw new Error('Plugin not found.');
      return row;
    };
    const skill = async (id: string) => {
      const row = (await listManagedSkills()).find(s => s.id === id);
      if (!row) throw new Error('Managed skill not found.');
      return row;
    };
    switch (input.action) {
      case 'plugin_install': {
        const snapshot = pluginManager.snapshot();
        const entry = snapshot.catalog.find(p => p.id === input.catalogId);
        if (!entry) return fail('Only an exact bundled catalog entry can be installed from GPT.');
        if (snapshot.plugins.some(p => p.catalogId === input.catalogId)) return fail('Already installed. Inspect the existing plugin.');
        await confirmation(mainText('Install {0}?').replace('{0}', () => entry.name),
          mainText('CoS will install and start the catalog integration ({0}). Review its source and requirements in Plugins if unsure.').replace('{0}', () => entry.id));
        await stillOwner();
        if (pluginManager.snapshot().plugins.some(p => p.catalogId === input.catalogId)) return fail('Already installed.');
        return response(pluginInventory(await pluginManager.install({ catalogId: entry.id })));
      }
      case 'plugin_restart': {
        plugin(input.id); await stillOwner();
        const snapshot = await pluginManager.restart(input.id);
        await rearmPluginRefresh('plugins');
        return response(pluginInventory(snapshot));
      }
      case 'plugin_enable': plugin(input.id); await stillOwner(); return response(pluginInventory(await pluginManager.setEnabled(input.id, input.enabled)));
      case 'plugin_tool_enable': {
        if (!plugin(input.id).tools.some(t => t.name === input.name)) return fail('Plugin tool not found.');
        await stillOwner();
        return response(pluginInventory(await pluginManager.setToolEnabled(input.id, input.name, input.enabled)));
      }
      case 'plugin_update':
      case 'plugin_remove': {
        const selected = plugin(input.id);
        await confirmation(mainText(input.action === 'plugin_update' ? 'Update {0}?' : 'Remove {0}?').replace('{0}', () => selected.name), selected.id + ' (' + selected.version + ')');
        await stillOwner();
        const current = plugin(input.id);
        if (current.version !== selected.version || current.name !== selected.name) return fail('Plugin changed; inspect again.');
        return response(pluginInventory(await (input.action === 'plugin_update' ? pluginManager.update(input.id) : pluginManager.uninstall(input.id))));
      }
      case 'plugin_refresh': {
        await stillOwner();
        const requested = await requestWorkspacePluginRefresh();
        return response({ requested, state: 'requested', note: 'Refresh is not confirmed until provider evidence arrives; inspect status.' });
      }
      case 'skill_refresh': {
        const rows = await listManagedSkills(); await stillOwner(); return response(skillInventory(rows));
      }
      case 'skill_enable': await skill(input.id); await stillOwner(); return response(skillInventory(await setManagedSkillEnabled(input.id, input.enabled)));
      case 'skill_import': {
        const location = parseGitHubSkillUrl(input.url);
        await confirmation(mainText('Import GitHub skill?'), location.owner + '/' + location.repository + '\n' + input.url);
        await stillOwner();
        return response(skillInventory(await importGitHubSkill(input.url)));
      }
      case 'skill_update':
      case 'skill_remove': {
        const selected = await skill(input.id);
        await confirmation(mainText(input.action === 'skill_update' ? 'Update {0}?' : 'Remove {0}?').replace('{0}', () => selected.name), selected.id);
        await stillOwner();
        const current = await skill(input.id);
        if (current.origin?.revision !== selected.origin?.revision || current.name !== selected.name) return fail('Skill changed; inspect again.');
        await stillOwner();
        if (input.action === 'skill_update') {
          const result = await updateGitHubSkill(input.id, directory => shell.trashItem(directory));
          return response({ status: result.status, skills: skillInventory(result.skills), warning: !!result.warning });
        }
        await removeSkill(input.id, directory => shell.trashItem(directory));
        return response(skillInventory(await listManagedSkills()));
      }
      case 'chat_create':
      case 'chat_send': {
        if (!actionsAllowed()) return fail('Enable Local control API and Allow actions to send messages.');
        const authorize = async () => {
          const current = await stillOwner();
          if (input.action === 'chat_send') {
            if (input.sessionId === current.id) throw new Error('Use the current chat normally; this action is for other chats.');
            await target(reg, input.sessionId, true);
          } else {
            // A reused UUID must not replay a receipt from a different project.
            const existing = await readSession(input.id);
            if (existing && existing.projectId !== current.projectId) throw new Error('Message id belongs to another project.');
          }
        };
        const body = input.action === 'chat_send'
          ? { id: input.id, sessionId: input.sessionId, text: input.text, interrupt: input.interrupt, ...input.selection }
          : { id: input.id, text: input.text, ...input.selection, ...(source.projectId ? { projectId: source.projectId } : {}) };
        const reply = await sendControlInput(body, authorize);
        return response({ status: reply.status, result: reply.body, note: 'Accepted is not delivered. Inspect receipt with the same id.' });
      }
      case 'chat_cancel': {
        if (!actionsAllowed()) return fail('Enable Local control API and Allow actions to cancel messages.');
        const before = await target(reg, input.sessionId, true);
        const cancelled = await cancelDesktopInput(input.id, async (row, paired) => {
          if (paired || row.opening || row.sessionId !== before.id || row.conversationId !== before.conversationId ||
              row.finishOwner || row.purpose === 'decision' || automaticSendKind(row) !== null ||
              deliveryProof(row) !== 'pending' || deliveryProof({ ...row, state: 'cancelled' }) !== 'not_sent') return false;
          await stillOwner();
          const after = await target(reg, input.sessionId, true);
          return actionsAllowed() && after.conversationId === before.conversationId && after.projectId === before.projectId;
        });
        if (!cancelled) return fail('No matching cancellable input. Opening, paired, automatic and already-authorized sends are protected.');
        return response({ id: input.id, sessionId: before.id, state: 'cancelled', delivery: 'not_sent' });
      }
      case 'chat_rename': {
        if (!actionsAllowed()) return fail('Enable Local control API and Allow actions to rename chats.');
        const before = await target(reg, input.sessionId, true);
        if (before.conversationId !== input.conversationId) return fail('The target chat changed. Inspect again.');
        await renameSession(input.sessionId, input.title, 'manual', input.conversationId, async summary => {
          await stillOwner();
          const live = await target(reg, input.sessionId, true);
          if (!actionsAllowed() || summary.conversationId !== before.conversationId || summary.projectId !== before.projectId ||
              live.conversationId !== before.conversationId || live.projectId !== before.projectId || summary.title !== before.title)
            throw new Error('The chat or its title changed before rename. Inspect again.');
        });
        notifyChanged(input.sessionId);
        return response({ sessionId: input.sessionId, title: input.title, scope: 'local', state: 'saved' });
      }
      case 'chat_stop': {
        if (!actionsAllowed()) return fail('Enable Local control API and Allow actions to stop chats.');
        const before = await target(reg, input.sessionId, true);
        if (source.id === before.id) return fail('Use the current chat normally; Stop is for another permitted chat.');
        if (before.conversationId !== input.conversationId) return fail('The target chat changed. Inspect again.');
        const authorize = async () => {
          await stillOwner();
          const live = await target(reg, input.sessionId, true);
          if (!actionsAllowed() || live.conversationId !== before.conversationId || live.projectId !== before.projectId)
            throw new Error('The chat or its authority changed. Inspect again.');
        };
        const controls = await stopSessionTurn(input.sessionId, input.turnId,
          { from: 'CoS management', expectedConversationId: input.conversationId, authorize });
        return response({ sessionId: input.sessionId, turnId: input.turnId, live: projectLive(controls),
          note: 'Stop was requested; inspect the recorded turn for its outcome.' });
      }
      case 'project_rename':
      case 'project_color': {
        if (!source.projectId || input.projectId !== source.projectId)
          return fail('Only the current project can be changed.');
        const authorize = async () => { await stillOwner(); };
        const updated = input.action === 'project_rename'
          ? await renameGitHubProject(input.projectId, input.name, authorize)
          : await setProjectColor(input.projectId, input.color, authorize);
        notifyChanged(source.id);
        return response(projectView(updated));
      }
      case 'project_add': {
        const resolved = await resolvePath(getConfig().roots, input.folder);
        await confirmation(mainText('Add CoS project?'), resolved.real);
        await stillOwner();
        return response(projectView(await addProject(resolved.real)));
      }
      case 'project_github_add': {
        if (!source.projectId) return fail('Start in a GitHub CLI-connected CoS project to select its verified account.');
        const current = await getProject(source.projectId);
        const accountId = current?.githubCli?.accountId;
        if (!current?.githubOnly || current.ungrouped || !accountId) return fail('Connect the GitHub account in the repository picker first.');
        const url = parseGitHubRepository(input.url).url;
        const verified = await githubCli.verifyRepository(url, accountId);
        await confirmation(mainText('Add GitHub-only CoS project?'), verified.repository.url + '\n' + mainText('Verified GitHub account ID: {0}').replace('{0}', () => String(accountId)));
        await stillOwner();
        const live = await getProject(source.projectId);
        if (!live?.githubOnly || live.ungrouped || live.githubCli?.accountId !== accountId || live.githubCli.repositoryId !== current.githubCli?.repositoryId)
          return fail('The selected GitHub project/account changed.');
        const checked = await githubCli.verifyRepository(verified.repository.url, accountId);
        if (checked.binding.accountId !== accountId || checked.binding.repositoryId !== verified.binding.repositoryId)
          return fail('The GitHub repository identity changed.');
        await stillOwner();
        return response(projectView(await addGitHubProject(checked.repository.url, undefined, checked.binding, { preserveExistingBinding: true })));
      }
      case 'project_native_create': {
        if (!source.projectId) return fail('Open a chat inside the CoS project first.');
        await stillOwner();
        return response(projectView(await createChatgptProjectFor(source.projectId)));
      }
    }
  })));
}
