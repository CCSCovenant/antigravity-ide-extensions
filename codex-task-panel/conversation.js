const MarkdownIt = require('./vendor/markdown-it.min.js');
const md = new MarkdownIt({ html: false, breaks: true });
md.disable('image');

const roles = {
  exec: { name: '执行', label: '执行 EXEC' },
  plan: { name: '审核', label: '审核 REVIEW' },
  review: { name: '审核', label: '审核 REVIEW' }
};
const statuses = { running: '运行中', done: '已完成', error: '失败', disconnected: '已断开' };
const stepPaths = {
  file_change: '<path d="M4 1h5l3 3v11H4z M9 1v3h3 M6 8h4 M6 11h4"/>',
  command_execution: '<rect x="1.5" y="2.5" width="13" height="11" rx="2"/><path d="m4 6 2 2-2 2m4 0h4"/>',
  reasoning: '<path d="M5 11V9.5a4 4 0 1 1 6 0V11zm1 2h4m-3 2h2"/>',
  web_search: '<circle cx="7" cy="7" r="4"/><path d="m10 10 4 4"/>',
  mcp_tool_call: '<path d="M5 2v4m6-4v4M3 6h10m-9 0v2a4 4 0 0 0 8 0V6m-4 6v3"/>',
  todo_list: '<path d="m2 4 1 1 2-2m-3 5 1 1 2-2m-3 5 1 1 2-2m2-7h7M7 8h7m-7 4h7"/>',
  error: '<circle cx="8" cy="8" r="6"/><path d="M8 5v4m0 2v.1"/>',
  tool: '<path d="m8 2 6 3v6l-6 3-6-3V5z M2 5l6 3 6-3M8 8v6"/>'
};
const stepIcons = Object.fromEntries(Object.entries(stepPaths).map(([kind, shapes]) => [kind,
  '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + shapes + '</svg>'
]));

function itemKind(item) {
  return item.kind || (item.id?.startsWith('msg_') ? 'agent_message' : 'tool');
}

function cleanCommand(command) {
  const wrapper = /^(?:"[^"\r\n]*[\\/]pwsh\.exe"|'[^'\r\n]*[\\/]pwsh\.exe')(?:\s+-NoProfile)?\s+-Command\s+/i;
  const body = command?.replace(wrapper, '');
  return body === command ? command : body.replace(/^(["'])([\s\S]*)\1$/, '$2');
}

function applyEvent(task, event) {
  if (event.type === 'start') {
    return { ...event, updatedAt: event.started || '', role: event.role || 'exec', status: 'running', children: new Map(), stepCount: 0 };
  }
  if (!task) return;
  if (event.type === 'user' || event.type === 'session') {
    for (const key of ['role', 'model', 'effort', 'serviceTier', 'verbosity', 'sandbox']) {
      if (event[key]) task[key] = event[key];
    }
  }
  switch (event.type) {
    case 'session':
      task.session = event.id;
      break;
    case 'user':
      if (event.timestamp) task.updatedAt = event.timestamp;
      if (event.parentConversationId && !task.parentConversationId) task.parentConversationId = event.parentConversationId;
      task.turn = event.id;
      task.ownerPid = event.ownerPid;
      task.status = 'running';
      task.children.set(event.id, {
        role: task.role, model: task.model, effort: task.effort,
        serviceTier: task.serviceTier, verbosity: task.verbosity, ...event, kind: 'user'
      });
      break;
    case 'step': {
      const key = (task.turn || '') + ':' + event.id;
      if (!task.children.has(key) && itemKind(event) !== 'agent_message') task.stepCount++;
      task.children.set(key, event);
      break;
    }
    case 'usage':
      task.usage = event;
      task.children.set((task.turn || '') + ':usage', { ...event, kind: 'usage' });
      break;
    case 'end':
      if (event.timestamp) task.updatedAt = event.timestamp;
      task.status = event.status;
      break;
  }
  return task;
}

function blocks(entries) {
  const result = [];
  for (const [key, item] of entries) {
    const kind = itemKind(item);
    const entry = { ...item, key, kind };
    if (kind === 'user' || kind === 'agent_message') {
      result.push({ ...entry, type: kind, html: md.render(item.title || '') });
    } else if (kind === 'usage') {
      result.push(entry);
    } else {
      let group = result.at(-1);
      if (group?.type !== 'tools') {
        group = { type: 'tools', key, steps: [] };
        result.push(group);
      }
      if (kind === 'command_execution') entry.title = cleanCommand(item.title);
      group.steps.push(entry);
    }
  }
  return result;
}

function modelLabel(item) {
  return [item.model, item.effort, (item.serviceTier && item.serviceTier !== 'default' ? '⚡' + item.serviceTier : '')]
    .filter(Boolean).join(' · ') || 'default';
}

function stepDetail(step) {
  return step.detail || (step.exitCode != null ? '退出码 ' + step.exitCode : statuses[step.status]) || '';
}

function usageLabel(usage, compact = false) {
  const format = n => n == null ? '—' : compact && n >= 1000
    ? new Intl.NumberFormat('en', { maximumFractionDigits: 1 }).format(n / 1000) + 'k'
    : new Intl.NumberFormat('en').format(n);
  const input = format(usage.inputTokens);
  const output = format(usage.outputTokens);
  return compact ? 'in ' + input + ' · out ' + output
    : 'Tokens: in ' + input + ' / cached ' + format(usage.cachedInputTokens) + ' / out ' + output;
}

module.exports = { applyEvent, blocks, roles, statuses, stepIcons, modelLabel, stepDetail, usageLabel };
