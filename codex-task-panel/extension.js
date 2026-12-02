const vscode = require('vscode');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');
const { applyEvent, roles, statuses, modelLabel, usageLabel } = require('./conversation');
const { createChat } = require('./chat');

const { createParentResolver } = require('./parent-conversations');
const { buildTaskTree, formatGroupDescription } = require('./task-tree');

const icons = { running: 'loading~spin', done: 'pass', error: 'error', disconnected: 'debug-disconnect' };
const taskIdPattern = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}';
const filePattern = new RegExp('^(' + taskIdPattern + ')\\.jsonl$', 'i');
const uriPattern = new RegExp('^/task/(' + taskIdPattern + ')$', 'i');
const pkg = require('./package.json');
const { syncAgentIntegration, cleanAgentIntegration } = require('./agent-integration');
const configSchema = pkg.contributes.configuration.properties;

function getConfig(scope) {
  const settings = vscode.workspace.getConfiguration('codexTasks', scope);
  return Object.fromEntries(Object.entries(configSchema).map(([name, setting]) => {
    const key = name.slice('codexTasks.'.length);
    const value = settings.get(key);
    if (setting.type === 'number') {
      return [key, Number.isFinite(value)
        ? Math.min(setting.maximum, Math.max(setting.minimum, Math.trunc(value))) : setting.default];
    }
    if (setting.type === 'boolean') return [key, typeof value === 'boolean' ? value : setting.default];
    const trimmed = typeof value === 'string' && value.trim();
    const valid = typeof trimmed === 'string' && (!setting.enum || setting.enum.includes(trimmed));
    return [key, valid ? trimmed : setting.default];
  }));
}

function activate(context) {
  const sync = () => syncAgentIntegration({ extensionPath: context.extensionPath, version: pkg.version,
    pwshPath: config.pwshPath, nodePath: config.nodePath });
  function syncIntegration() {
    try { sync(); } catch (error) {
      void vscode.window.showWarningMessage('Codex Agent 集成同步失败：' + error.message);
    }
  }
  const panelDir = path.join(process.env.LOCALAPPDATA, 'CodexTaskPanel');
  const folder = path.join(panelDir, 'tasks');
  fs.mkdirSync(folder, { recursive: true });
  const allTasks = new Map();
  const readers = new Map();
  const changed = new vscode.EventEmitter();
  let selected;
  const parentResolver = createParentResolver();
  let indexDirty = true;
  let currentTree = buildTaskTree([]);
  let config;
  let timer;

  function syncConfig() {
    const previousInterval = config?.panelPollIntervalMs;
    config = getConfig();
    const target = path.join(panelDir, 'config.json');
    const temporary = target + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
    try { fs.renameSync(temporary, target); }
    finally { fs.rmSync(temporary, { force: true }); }
    if (config.panelPollIntervalMs !== previousInterval) {
      clearInterval(timer);
      timer = setInterval(reconcile, config.panelPollIntervalMs);
    }
  }

  function row(task, parentTitle) {
    const item = new vscode.TreeItem(task.title.replace(/\s+/g, ' ').trim(), vscode.TreeItemCollapsibleState.None);
    const role = roles[task.role] || roles.exec;
    const model = modelLabel(task);
    const stepCount = task.stepCount;
    item.iconPath = new vscode.ThemeIcon(icons[task.status]);
    item.description = '[' + role.name + '] ' + model + ' · ' + statuses[task.status] +
      (stepCount ? ' · ' + stepCount + ' 步' : '');
    const tip = new vscode.MarkdownString();
    for (const line of [
      task.title, '父会话 ' + parentTitle, '角色 ' + role.label, '模型 ' + (task.model || 'default'), '推理 ' + (task.effort || 'default'),
      '沙箱 ' + (task.sandbox || '—'), '工作目录 ' + task.cwd, '会话 ID ' + (task.session || '—'),
      task.usage ? usageLabel(task.usage) : 'Tokens: —'
    ]) {
      tip.appendText(line);
      tip.appendMarkdown('  \n');
    }
    item.tooltip = tip;
    item.command = { command: 'codexTasks.open', title: '查看任务', arguments: [task.id] };
    return item;
  }

  const provider = {
    onDidChangeTreeData: changed.event,
    getChildren(element) {
      if (!element) return currentTree.roots;
      if (element.kind === 'archive') return element.groups;
      if (element.kind === 'group') return element.tasks.map(task => ({
        kind: 'task', key: 'task:' + task.id, task, parentTitle: element.title
      }));
      return [];
    },
    getTreeItem(element) {
      const { Collapsed, Expanded } = vscode.TreeItemCollapsibleState;
      let item;
      if (element.kind === 'archive') {
        item = new vscode.TreeItem('已归档会话', Collapsed);
        item.iconPath = new vscode.ThemeIcon('archive');
        item.description = element.totalTasks + ' 项 · ' + element.groups.length + ' 个对话';
        item.tooltip = '展开查看按 AGY 父会话分组的已完成/历史任务';
      } else if (element.kind === 'group') {
        item = new vscode.TreeItem(element.title, element.section === 'active' ? Expanded : Collapsed);
        item.iconPath = new vscode.ThemeIcon(element.isGrouped ? 'comment-discussion' : 'terminal');
        item.description = formatGroupDescription(element);
        const lines = [element.title];
        if (element.isGrouped) lines.push('父会话 ID ' + element.parentId);
        lines.push(item.description);
        item.tooltip = new vscode.MarkdownString().appendText(lines.join('\n'));
      } else {
        item = row(element.task, element.parentTitle);
      }
      item.id = element.key;
      return item;
    }
  };
  const timeline = vscode.window.createTreeView('codexTasks.timeline', { treeDataProvider: provider });
  const detail = createChat(context, allTasks, () => selected, task => getConfig(vscode.Uri.file(task.cwd)));
  const badge = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  badge.name = 'Codex Subagents';
  badge.command = 'codexTasks.list';

  function refresh() {
    currentTree = buildTaskTree(allTasks.values(), {
      resolveParent: parentResolver.describeParent,
      workspaceFolders: (vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath),
      filterByWorkspace: config.filterByWorkspace
    });
    timeline.message = currentTree.activeCount ? undefined :
      (config.filterByWorkspace ? '当前工作区无活跃 Codex 对话' : '当前无活跃 Codex 对话');
    timeline.description = config.filterByWorkspace ? '仅当前工作区' : undefined;
    const running = [...allTasks.values()].filter(task => task.status === 'running');
    badge.text = running.length ? '$(loading~spin) Codex · ' + running.length + ' 运行中' : '$(hubot) Codex';
    if (running.length === 1) badge.text += ' (第 ' + running[0].stepCount + ' 步)';
    badge.tooltip = 'Exec: ' + config.execModel + ' (' + config.execReasoningEffort + ', tier=' +
      config.execServiceTier + ') | Review: ' + config.planReviewModel + ' (' +
      config.planReviewReasoningEffort + ', tier=' + config.planReviewServiceTier + ')';
    badge.show();
    changed.fire();
    detail.refresh();
  }

  function read(name) {
    const match = filePattern.exec(name);
    if (!match) return false;
    const id = match[1].toLowerCase();
    const file = path.join(folder, name);
    let fd;
    try { fd = fs.openSync(file, 'r'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      readers.delete(id);
      return allTasks.delete(id);
    }
    try {
      const size = fs.fstatSync(fd).size;
      let reader = readers.get(id);
      if (!reader || size < reader.offset) {
        reader = { offset: 0, rest: '', decoder: new StringDecoder('utf8') };
        readers.set(id, reader);
      }
      if (size <= reader.offset) return false;
      const buffer = Buffer.alloc(Math.min(65536, size - reader.offset));
      let updated = false;
      while (reader.offset < size) {
        const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, size - reader.offset), reader.offset);
        if (!n) break;
        reader.offset += n;
        const lines = (reader.rest + reader.decoder.write(buffer.subarray(0, n))).split('\n');
        reader.rest = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          reader.task = applyEvent(reader.task, JSON.parse(line));
          if (reader.task) {
            reader.task.id = id;
            if (!allTasks.has(id) && !reader.task.parentConversationId) indexDirty = true;
            allTasks.set(id, reader.task);
            updated = true;
          }
        }
      }
      return updated;
    } finally { fs.closeSync(fd); }
  }

  function scan() {
    let updated = false;
    for (const name of fs.readdirSync(folder)) {
      if (read(name)) updated = true;
    }
    if (indexDirty) {
      parentResolver.refreshBrainIndex();
      indexDirty = false;
      updated = true;
    }
    return updated;
  }

  async function list() {
    await vscode.commands.executeCommand('setContext', 'codexTasks.inDetail', false);
    await vscode.commands.executeCommand('codexTasks.timeline.focus');
  }

  async function open(id) {
    if (!id) return list();
    if (typeof id !== 'string' || !filePattern.test(id + '.jsonl')) return;
    id = id.toLowerCase();
    read(id + '.jsonl');
    const task = allTasks.get(id);
    if (!task) {
      vscode.window.showInformationMessage('未找到 Codex 任务。');
      return;
    }
    selected = task;
    refresh();
    await vscode.commands.executeCommand('setContext', 'codexTasks.inDetail', true);
    await vscode.commands.executeCommand('codexTasks.detail.focus');
  }

  function reconcile(forceRefresh = false) {
    let updated = scan();
    for (const task of allTasks.values()) {
      if (task.status !== 'running' || !task.ownerPid) continue;
      try { process.kill(task.ownerPid, 0); }
      catch (error) {
        if (error.code !== 'ESRCH') continue;
        if (read(task.id + '.jsonl')) updated = true;
        if (task.status === 'running') {
          task.status = 'disconnected';
          updated = true;
        }
      }
    }
    if (updated || forceRefresh) refresh();
  }

  syncConfig();
  syncIntegration();
  const watcher = fs.watch(folder, (_event, name) => {
    if (name ? read(name) : scan()) refresh();
  });
  reconcile(true);
  context.subscriptions.push(timeline, detail, badge, changed, {
    dispose() { clearInterval(timer); watcher.close(); }
  },
  vscode.commands.registerCommand('codexTasks.syncAgentIntegration', () =>
    vscode.window.showInformationMessage('已同步 Agent 集成：' + sync().pluginDir)),
  vscode.commands.registerCommand('codexTasks.cleanAgentIntegration', async () => {
    const choice = await vscode.window.showWarningMessage('清理 Codex 托管的 Agent 插件目录？', { modal: true }, '清理');
    if (choice !== '清理') return;
    const result = cleanAgentIntegration();
    return vscode.window.showInformationMessage(result.removed ? '已清理：' + result.pluginDir : result.reason);
  }),
  vscode.commands.registerCommand('codexTasks.toggleWorkspaceFilter', () =>
    vscode.workspace.getConfiguration('codexTasks').update('filterByWorkspace', !config.filterByWorkspace, vscode.ConfigurationTarget.Global)),
  vscode.commands.registerCommand('codexTasks.list', list),
  vscode.commands.registerCommand('codexTasks.open', open),
  vscode.commands.registerCommand('codexTasks.openBeside', () => detail.openBeside()),
  vscode.commands.registerCommand('codexTasks.openSettings', () =>
    vscode.commands.executeCommand('workbench.action.openSettings', '@ext:local.codex-task-panel')),
  vscode.window.registerUriHandler({ handleUri: uri => {
    const id = uriPattern.exec(uri.path)?.[1];
    if (id) return open(id);
  } }),
  vscode.workspace.onDidChangeWorkspaceFolders(refresh),
  vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('codexTasks')) return;
    syncConfig();
    if (event.affectsConfiguration('codexTasks.pwshPath') || event.affectsConfiguration('codexTasks.nodePath')) syncIntegration();
    refresh();
  }),
  vscode.workspace.onDidGrantWorkspaceTrust(refresh));
  return { provider, chat: detail };
}

module.exports = { activate };
