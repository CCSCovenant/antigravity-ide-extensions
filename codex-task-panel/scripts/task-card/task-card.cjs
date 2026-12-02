const fs = require('node:fs');
const path = require('node:path');
const { applyEvent, blocks, roles, statuses, stepIcons, modelLabel, stepDetail, usageLabel } = require('../../conversation');

const [id] = process.argv.slice(2);
if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw Error('需要有效的 CODEX_TASK ID');
const file = path.join(process.env.LOCALAPPDATA, 'CodexTaskPanel', 'tasks', id.toLowerCase() + '.jsonl');
const lines = fs.readFileSync(file, 'utf8').split('\n');
lines.pop(); // Only newline-terminated events have been committed by the writer.
const task = lines.filter(line => line.trim()).reduce((state, line) => applyEvent(state, JSON.parse(line)), undefined);
if (!task) throw Error('任务日志尚未就绪');
if (task.status === 'running' && task.ownerPid) {
  try { process.kill(task.ownerPid, 0); }
  catch (error) { if (error.code === 'ESRCH') task.status = 'disconnected'; }
}

const esc = s => String(s ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const history = blocks(task.children);
const toolSteps = block => block.type === 'tools' ? block.steps : [];
const steps = history.flatMap(toolSteps);
const turns = [];
let latestTurn = [];
for (const block of history) {
  if (block.type === 'user') {
    latestTurn = [];
    turns.push(latestTurn);
  } else {
    latestTurn.push(block);
  }
}
const agentMessages = turn => turn.filter(block => block.type === 'agent_message');
const messages = agentMessages(latestTurn);
const latestSteps = latestTurn.flatMap(toolSteps);
const doneSteps = latestSteps.filter(step => step.status === 'done').length;
const running = task.status === 'running';
const liveStatus = latestSteps.length
  ? '正在执行工具步骤（已完成 ' + doneSteps + '/' + latestSteps.length + ' 步）…'
  : '正在处理任务…';
const changes = steps.filter(step => step.kind === 'file_change').length;
const commands = steps.filter(step => step.kind === 'command_execution').length;
const role = roles[task.role] || roles.exec;
const status = statuses[task.status];
const statusPaths = {
  done: '<circle cx="8" cy="8" r="6"/><path d="m5 8 2 2 4-4"/>',
  error: '<circle cx="8" cy="8" r="6"/><path d="m6 6 4 4m0-4-4 4"/>',
  disconnected: '<path d="M5 2v3m6-3v3M3 5h10m-9 0v2a4 4 0 0 0 8 0V5m-4 6v3m-2 0h4"/>'
};
const statusIcon = running ? '<span class="ring" aria-hidden="true"></span>'
  : '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true">' +
    (statusPaths[task.status] || statusPaths.disconnected) + '</svg>';
const chevron = '<svg class="chevron" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" aria-hidden="true"><path d="m4 2 4 4-4 4"/></svg>';
const link = 'antigravity-ide://local.codex-task-panel/task/' + id;

function renderStep(step) {
  return '<li class="step ' + esc(step.status) + '">' + (stepIcons[step.kind] || stepIcons.tool) +
    '<code>' + esc(step.title) + '</code><span class="step-detail">' + esc(stepDetail(step)) + '</span></li>';
}

function renderReports(messages) {
  return messages.map((message, index) =>
    '<div class="report' + (index < messages.length - 1 ? ' milestone' : '') +
    '"><div class="markdown">' + message.html + '</div></div>'
  ).join('');
}

const pastReports = turns.slice(0, -1).map((turn, index) => {
  const reports = agentMessages(turn);
  return reports.length
    ? '<section><p class="past-turn-label">第 ' + (index + 1) + ' 轮</p>' + renderReports(reports) + '</section>'
    : '';
}).join('');

process.stdout.write(`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(task.title)}</title>
<style>
*{box-sizing:border-box}
body{margin:0;color:var(--foreground);font:13px/1.5 system-ui,sans-serif}
.card{max-height:410px;overflow:auto;padding:12px 14px;border:1px solid var(--card-border,var(--border));border-radius:12px;background:var(--card)}
header,.identity,.meta{display:flex;align-items:center;gap:8px;min-width:0}
header{justify-content:space-between;flex-wrap:wrap;row-gap:6px}
.identity{flex:1 1 220px}
.meta{flex-wrap:wrap}
h1{margin:0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:inherit;font-weight:650}
.pill{display:inline-flex;align-items:center;flex-shrink:0;min-height:21px;padding:0 7px;border:1px solid var(--border);border-radius:999px;white-space:nowrap;font-size:11px;color:var(--muted-foreground)}
.role{color:var(--foreground);font-weight:600}
.model,code{color:var(--code-foreground,var(--foreground));font-family:ui-monospace,Consolas,monospace}
a,.link{color:var(--link)}
.link{text-decoration:none;font-weight:600}
.link:hover{text-decoration:underline}
.status,.status svg{display:inline-flex;flex:none}
.running{color:var(--link)}.done{color:var(--success)}.error{color:var(--error)}.disconnected{color:var(--warning)}
.ring{display:block;width:14px;height:14px;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;animation:spin 850ms linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}@media(prefers-reduced-motion:reduce){.ring{animation:none}}
details{margin:8px 0 0}
.activity{padding:5px 8px;border:1px solid var(--border);border-radius:8px}
summary{display:flex;align-items:center;gap:6px;cursor:pointer;list-style:none;color:var(--muted-foreground)}
summary::-webkit-details-marker{display:none}
summary .pill{margin-left:auto}
details[open]>summary .chevron{transform:rotate(90deg)}
.chevron{flex:none}
.steps{max-height:200px;overflow-y:auto;margin:6px 0 0;padding:0;list-style:none}
.step{display:grid;grid-template-columns:16px minmax(0,1fr) auto;gap:7px;align-items:start;padding:5px 0;border-top:1px solid var(--border)}
.step code{white-space:pre-wrap;overflow-wrap:anywhere;font-size:11px}
.step-detail{color:var(--muted-foreground);font-size:11px}
.step.error .step-detail{color:var(--error)}
.reports,.past-reports{margin-top:6px;overflow-y:auto;overflow-wrap:anywhere}
.reports{max-height:260px}
.past-reports{max-height:180px}
.report{padding:6px 0;color:var(--foreground)}
.report+.report{border-top:1px solid var(--border)}
.milestone{position:relative;padding-left:14px;color:var(--muted-foreground);font-size:12.5px}
.milestone::before{content:"•";position:absolute;left:2px}
.live-status,.past-turn-label{margin:5px 0;color:var(--muted-foreground);font-size:11px}
.markdown>:first-child{margin-top:0}.markdown>:last-child{margin-bottom:0}
.markdown p{margin:.4em 0}.markdown pre,.markdown table{max-width:100%;overflow:auto}.markdown pre{padding:8px;border:1px solid var(--border);border-radius:6px}
</style>
<script src="https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js" defer></script>
</head>
<body>
<article class="card">
  <header class="flex flex-wrap items-center justify-between">
    <div class="identity">
      <span class="status ${esc(task.status)}" role="img" aria-label="${esc(status)}" title="${esc(status)}">${statusIcon}</span>
      <span class="pill role">Codex · ${role.name}</span>
      <h1 title="${esc(task.title)}">${esc(task.title)}</h1>
    </div>
    <div class="meta">
      <span class="pill model">${esc(modelLabel(task))}</span>
      ${running ? '<span class="pill" id="elapsed">运行中</span>' : ''}
      ${turns.length > 1 ? '<span class="pill">共 ' + turns.length + ' 轮对话</span>' : ''}
      <a class="pill link" href="${link}">打开会话 ↗</a>
    </div>
  </header>
  ${pastReports ? '<details data-k="history"><summary>' + chevron + '历史轮次（' + (turns.length - 1) +
    ' 轮）</summary><div class="past-reports">' + pastReports + '</div></details>' : ''}
  ${messages.length || running ? '<section class="reports" aria-label="进度汇报">' + renderReports(messages) +
    (running ? '<p class="live-status">' + liveStatus + '</p>' : '') + '</section>' : ''}
  <details class="activity" data-k="tools-${id}">
    <summary>${chevron}<span>工具调用明细 · 共 ${steps.length} 步（文件变更 ${changes} · 命令 ${commands}）</span>
    ${task.usage ? '<span class="pill">' + usageLabel(task.usage, true) + '</span>' : ''}</summary>
    ${steps.length ? '<ul class="steps">' + steps.map(renderStep).join('') + '</ul>' : ''}
  </details>
</article>
${running ? `<script>
(() => {
  const card = document.querySelector('.card');
  const steps = document.querySelector('.steps');
  const reports = document.querySelector('.reports');
  const details = [...document.querySelectorAll('details[data-k]')];
  try {
    const state = JSON.parse(window.name);
    for (const detail of details) {
      const open = state.details?.[detail.dataset.k];
      if (typeof open === 'boolean') detail.open = open;
    }
    card.scrollTop = state.card ?? 0;
    if (steps) steps.scrollTop = state.steps ?? 0;
  } catch {}
  reports.scrollTop = reports.scrollHeight;

  const save = () => {
    window.name = JSON.stringify({
      details: Object.fromEntries(details.map(detail => [detail.dataset.k, detail.open])),
      card: card.scrollTop,
      steps: steps?.scrollTop ?? 0
    });
  };
  for (const detail of details) detail.addEventListener('toggle', save);
  card.addEventListener('scroll', save);
  steps?.addEventListener('scroll', save);

  const elapsed = document.getElementById('elapsed');
  const started = ${Date.parse(task.started)};
  const updateElapsed = () => {
    const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
    const minutes = String(Math.floor(seconds / 60)).padStart(2, '0');
    const remainder = String(seconds % 60).padStart(2, '0');
    elapsed.textContent = '运行中 · ' + minutes + ':' + remainder;
  };
  if (Number.isFinite(started)) {
    updateElapsed();
    setInterval(updateElapsed, 1000);
  }
  if (location.protocol === 'file:' || location.protocol.startsWith('http') || location.protocol.startsWith('vscode')) {
    setTimeout(() => location.reload(), 2000);
  }
})();
</script>` : '<script>window.name = "";</script>'}
</body>
</html>
`);

