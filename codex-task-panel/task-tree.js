const path = require('node:path');

function taskTimestamp(task) {
  const value = task.updatedAt || task.started || '';
  return typeof value === 'number' ? new Date(value).toISOString() : value;
}

function matchesWorkspace(task, folders) {
  return [task.cwd, ...(task.addDir || [])].some(location => location && folders.some(folder => {
    const relative = path.relative(folder, location);
    return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
  }));
}

const independent = { id: '__ungrouped__', title: '独立会话', isGrouped: false };
function buildTaskTree(tasks, { resolveParent = () => independent, workspaceFolders = [], filterByWorkspace = false } = {}) {
  const entries = Array.from(tasks, task => ({ task, parent: resolveParent(task) }));
  let visible = entries;
  if (filterByWorkspace && workspaceFolders.length) {
    const matching = entries.filter(({ task }) => matchesWorkspace(task, workspaceFolders));
    const parents = new Set(matching.filter(e => e.parent.isGrouped).map(e => e.parent.id));
    const direct = new Set(matching);
    visible = entries.filter(e => e.task.status === 'running' || direct.has(e) || parents.has(e.parent.id));
  }

  function groupByParent(list, section) {
    const groups = new Map();
    for (const { task, parent } of list) {
      if (!groups.has(parent.id)) groups.set(parent.id, {
        kind: 'group', section, key: section + ':' + parent.id, parentId: parent.id,
        isGrouped: parent.isGrouped, title: parent.title, counts: { running: 0, done: 0, error: 0, disconnected: 0 }, tasks: []
      });
      const group = groups.get(parent.id);
      group.tasks.push(task);
      if (Object.hasOwn(group.counts, task.status)) group.counts[task.status]++;
    }
    for (const group of groups.values()) {
      group.tasks.sort((a, b) => taskTimestamp(b).localeCompare(taskTimestamp(a)));
      group.latestActivity = taskTimestamp(group.tasks[0]);
    }
    return [...groups.values()].sort((a, b) => b.latestActivity.localeCompare(a.latestActivity) ||
      Number(b.isGrouped) - Number(a.isGrouped) || a.title.localeCompare(b.title));
  }

  const active = visible.filter(e => e.task.status === 'running');
  const archived = visible.filter(e => e.task.status !== 'running');
  const activeGroups = groupByParent(active, 'active');
  const archivedGroups = groupByParent(archived, 'archived');
  const roots = [...activeGroups];
  if (archived.length) roots.push({ kind: 'archive', key: 'archive-root', totalTasks: archived.length, groups: archivedGroups });
  return { roots, activeCount: active.length, archivedCount: archived.length, activeGroups, archivedGroups };
}

function formatGroupDescription({ section, counts }) {
  if (section === 'active') return counts.running + ' 运行中';
  return [['done', '已完成'], ['error', '失败'], ['disconnected', '已断开']]
    .filter(([key]) => counts[key]).map(([key, label]) => counts[key] + ' ' + label).join(' · ');
}

module.exports = { buildTaskTree, formatGroupDescription };
