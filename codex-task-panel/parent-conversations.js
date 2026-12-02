const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function parseAnnotationTitle(text) {
  const match = /(?:^|\s)title\s*:\s*"((?:\\.|[^"\\])*)"/.exec(text);
  if (!match) return '';
  const escapes = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' };
  return match[1].replace(/(?:\\[0-7]{1,3})+|\\(["\\nrt])/g, (sequence, escaped) =>
    escaped ? escapes[escaped] : Buffer.from(sequence.slice(1).split('\\').map(byte => parseInt(byte, 8))).toString()
  ).trim();
}

function extractFirstUserPrompt(transcriptPath) {
  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const buffer = Buffer.alloc(16384);
    const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
    for (const line of buffer.toString('utf8', 0, size).split('\n')) {
      if (!line.trim()) continue;
      const record = JSON.parse(line);
      if (record.type !== 'USER_INPUT') continue;
      const prompt = Object.values(record).filter(value => typeof value === 'string')
        .join('\n').match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
      return Array.from(prompt?.[1].trim().replace(/\s+/g, ' ') || '').slice(0, 40).join('');
    }
  } catch { return ''; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  return '';
}

function createParentResolver({ appDataDir = path.join(os.homedir(), '.gemini', 'antigravity') } = {}) {
  const brain = path.join(appDataDir, 'brain');
  const index = new Map();
  const cache = new Map();
  const card = /^codex-task-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.html$/i;
  function refreshBrainIndex() {
    index.clear();
    if (!fs.existsSync(brain)) return;
    for (const dir of fs.readdirSync(brain, { withFileTypes: true })) {
      if (!dir.isDirectory()) continue;
      for (const entry of fs.readdirSync(path.join(brain, dir.name), { withFileTypes: true })) {
        const match = entry.isFile() && card.exec(entry.name);
        if (match) index.set(match[1].toLowerCase(), dir.name.toLowerCase());
      }
    }
  }
  function cached(file, read) {
    const stamp = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (stamp === undefined) return '';
    if (cache.get(file)?.stamp !== stamp) cache.set(file, { stamp, title: read(file) });
    return cache.get(file).title;
  }
  function resolveParentId(task) {
    return task.parentConversationId?.trim().toLowerCase() || index.get(task.id?.toLowerCase()) || '';
  }
  function resolveParentTitle(id) {
    if (!id) return '独立会话';
    return cached(path.join(appDataDir, 'annotations', id + '.pbtxt'), file => parseAnnotationTitle(fs.readFileSync(file, 'utf8')))
      || cached(path.join(brain, id, '.system_generated', 'logs', 'transcript.jsonl'), extractFirstUserPrompt)
      || 'AGY 会话 ' + id.slice(0, 8);
  }
  function describeParent(task) {
    const id = resolveParentId(task);
    return { id: id || '__ungrouped__', isGrouped: Boolean(id), title: resolveParentTitle(id) };
  }
  return { refreshBrainIndex, resolveParentId, resolveParentTitle, describeParent };
}

module.exports = { parseAnnotationTitle, extractFirstUserPrompt, createParentResolver };
