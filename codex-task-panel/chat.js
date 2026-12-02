const vscode = require('vscode');
const { blocks, roles, statuses, stepIcons, modelLabel, stepDetail, usageLabel } = require('./conversation');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

function createChat(context, tasks, selection, getConfig) {
  const views = new Set();
  const pending = new Map();
  const active = new Set();
  const errors = new Map();
  let panel;
  const html = fs.readFileSync(context.asAbsolutePath('chat.html'), 'utf8');

  function optionsFor(task) {
    const config = getConfig(task);
    const exec = { role: 'exec', model: config.execModel, effort: config.execReasoningEffort,
      serviceTier: config.execServiceTier };
    const planReview = { role: 'review', model: config.planReviewModel,
      effort: config.planReviewReasoningEffort, serviceTier: config.planReviewServiceTier };
    return [
      { role: '', label: '跟随当前任务（' + (roles[task.role] || roles.exec).name + '）' },
      { ...exec, label: '执行 · ' + (exec.model ? modelLabel(exec) : 'CLI 默认') },
      { ...planReview, label: '审核 · ' + (planReview.model ? modelLabel(planReview) : 'CLI 默认') }
    ];
  }

  function render() {
    const task = selection();
    if (!task || !views.size) return;
    const busy = active.has(task.id) || task.status === 'running';
    const waiting = pending.get(task.id);
    const available = !!task.session && !task.ephemeral && vscode.workspace.isTrusted;
    const notice = errors.get(task.id) || (waiting ? '等待当前回复结束后发送'
      : !vscode.workspace.isTrusted ? '请在受信任的工作区中继续对话。'
      : task.ephemeral ? '此任务使用了临时会话。'
      : !task.session ? (busy ? '正在等待会话 ID。' : '本次调用未记录会话 ID。')
      : task.status === 'disconnected' ? '进程已被外部中断（如任务取消或服务重启）；会话上下文已保留，可在下方发消息直接恢复。' : '');
    const history = blocks(task.children).map(block => {
      if (block.type === 'usage') return { ...block, label: usageLabel(block) };
      if (block.type === 'tools') {
        return { ...block, steps: block.steps.map(step => ({
          ...step, detail: stepDetail(step), icon: stepIcons[step.kind] || stepIcons.tool
        })) };
      }
      if (block.type === 'user') {
        return { ...block, roleLabel: (roles[block.role] || roles.exec).label, modelLabel: modelLabel(block) };
      }
      return block;
    });
    const message = {
      type: 'render', task: {
        id: task.id, title: task.title, busy, canSend: available && !waiting, notice,
        role: (roles[task.role] || roles.exec).label, model: modelLabel(task), sandbox: task.sandbox,
        state: task.status, status: statuses[task.status], blocks: history, options: optionsFor(task)
      }
    };
    if (panel) panel.title = 'Codex · ' + task.title;
    for (const view of views) view.webview.postMessage(message);
  }

  async function run(task, reply) {
    active.add(task.id);
    errors.delete(task.id);
    render();
    let tmp;
    try {
      tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-panel-'));
      const prompt = path.join(tmp, 'message.txt');
      fs.writeFileSync(prompt, reply.text, 'utf8');
      const args = [
        '-NoProfile', '-File', path.join(context.extensionPath, 'scripts', 'reply.ps1'), '-TaskId', task.id, '-PromptFile', prompt
      ];
      if (reply.modelOverride) args.push('-ModelOverride', reply.modelOverride);
      if (reply.effortOverride) args.push('-EffortOverride', reply.effortOverride);
      if (reply.serviceTierOverride) args.push('-ServiceTierOverride', reply.serviceTierOverride);
      if (reply.roleOverride) args.push('-RoleOverride', reply.roleOverride);
      const pwsh = [getConfig(task).pwshPath, process.env.CODEX_TASK_PANEL_PWSH]
        .find(file => file && fs.statSync(file, { throwIfNoEntry: false })?.isFile());
      const child = spawn(pwsh || (process.platform === 'win32' ? 'pwsh.exe' : 'pwsh'), args,
        { cwd: task.cwd, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-3000); });
      await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error(stderr.trim() || 'Codex 退出码 ' + code)));
      });
    } catch (error) {
      errors.set(task.id, error.message);
      pending.delete(task.id);
    } finally {
      active.delete(task.id);
      if (tmp) {
        fs.rmSync(path.join(tmp, 'message.txt'), { force: true });
        fs.rmdirSync(tmp);
      }
      refresh();
    }
  }

  function refresh() {
    for (const [id, reply] of pending) {
      const task = tasks.get(id);
      if (task && task.status !== 'running' && !active.has(id)) {
        pending.delete(id);
        void run(task, reply);
      }
    }
    render();
  }

  function send({ id, text, modelOverride, effortOverride, serviceTierOverride, roleOverride }, view) {
    const task = selection();
    if (!task || task.id !== id || typeof text !== 'string' || !text.trim() ||
        !task.session || task.ephemeral || !vscode.workspace.isTrusted || pending.has(id)) {
      render();
      return;
    }
    const reply = { text, modelOverride, effortOverride, serviceTierOverride, roleOverride };
    if (active.has(id) || task.status === 'running') pending.set(id, reply);
    else void run(task, reply);
    view.webview.postMessage({ type: 'accepted', id });
    render();
  }

  function attach(view) {
    views.add(view);
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = html.replaceAll('NONCE', crypto.randomBytes(20).toString('hex'));
    view.webview.onDidReceiveMessage(message => {
      if (message.type === 'ready') render();
      if (message.type === 'send') send(message, view);
      if (message.type === 'openSettings') void vscode.commands.executeCommand('codexTasks.openSettings');
    });
    view.onDidDispose(() => {
      views.delete(view);
      if (panel === view) panel = undefined;
    });
  }

  function openBeside() {
    if (!selection()) return;
    if (panel) panel.reveal(vscode.ViewColumn.Beside);
    else {
      panel = vscode.window.createWebviewPanel('codexTasks.chat', 'Codex', vscode.ViewColumn.Beside,
        { enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true });
      attach(panel);
    }
    render();
  }

  const registration = vscode.window.registerWebviewViewProvider('codexTasks.detail',
    { resolveWebviewView: attach }, { webviewOptions: { retainContextWhenHidden: true } });
  return { refresh, openBeside, dispose() { panel?.dispose(); registration.dispose(); } };
}

module.exports = { createChat };
