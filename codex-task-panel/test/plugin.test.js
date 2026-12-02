const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { syncAgentIntegration, cleanAgentIntegration } = require('../agent-integration');
const pkg = require('../package.json');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(file, 'utf8');
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-panel-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('managed projection, idempotence and ownership', t => {
  const homeDir = temporary(t);
  const extensionPath = path.join(homeDir, 'extension with spaces');
  const args = { homeDir, extensionPath, version: pkg.version };
  const { pluginDir, updatedFiles } = syncAgentIntegration(args);
  const names = ['.managed-by-extension.json','plugin.json','rules/AGENTS.md','skills/codex-cli/SKILL.md'];
  assert.deepEqual(updatedFiles.sort(), names);
  const files = fs.readdirSync(pluginDir, { recursive: true }).filter(n => fs.statSync(path.join(pluginDir,n)).isFile());
  assert.deepEqual(files.map(n => n.split(path.sep).join('/')).sort(), names);
  const get = n => read(path.join(pluginDir,n));
  assert.deepEqual(JSON.parse(get(names[0])), { managedBy: 'local.codex-task-panel', version: pkg.version, extensionPath });
  assert.deepEqual(JSON.parse(get('plugin.json')), { name: 'codex-subagents', displayName: 'Codex Subagents',
    version: pkg.version, description: '由 Antigravity IDE 扩展 local.codex-task-panel 自动托管：提供 Codex 子代理协同准则与 codex-cli 技能，支持多代理并行调查/溯源、编码执行与代码审查。' });
  assert.doesNotMatch(get(names[2]), /^---/);
  assert.match(get(names[3]), /^---\nname: codex-cli\n/);
  for (const doc of names.slice(2).map(get)) {
    assert.doesNotMatch(doc, /-Mode plan/);
    for (const script of ['invoke_codex.ps1','task-card/task-card.cjs'])
      assert.ok(doc.includes(path.win32.join(extensionPath,'scripts',script)));
  }
  for (const name of names.slice(2)) {
    assert.match(get(name), /^pwsh -NoProfile -File /m);
    assert.match(get(name), /^node "/m);
  }
  const second = syncAgentIntegration(args);
  assert.deepEqual(second.updatedFiles, []);
  assert.deepEqual(second.skippedFiles.sort(), names);
  const pwshPath = path.join(homeDir, 'custom tools', 'pwsh.exe');
  const nodePath = path.join(homeDir, 'custom tools', 'node.exe');
  syncAgentIntegration({ ...args, pwshPath, nodePath });
  for (const name of names.slice(2)) {
    assert.ok(get(name).includes('& "' + pwshPath + '" -NoProfile -File'));
    assert.ok(get(name).includes('& "' + nodePath + '" "'));
  }
  assert.equal(cleanAgentIntegration({ homeDir }).removed, true);
  assert.equal(fs.existsSync(pluginDir), false);
  fs.mkdirSync(pluginDir);
  assert.equal(cleanAgentIntegration({ homeDir }).removed, false);
  assert.ok(fs.existsSync(pluginDir));
});

test('task card renders Markdown and legacy review role', t => {
  const local = temporary(t), id = randomUUID();
  const tasks = path.join(local, 'CodexTaskPanel/tasks');
  fs.mkdirSync(tasks, { recursive: true });
  const events = [{ type: 'start', id, role: 'plan', title: '历史任务', started: new Date().toISOString() },
    { type: 'user', id: 'turn1', title: '检查' },
    { type: 'step', id: 'msg_1', kind: 'agent_message', title: '**完成**', status: 'done' }];
  fs.writeFileSync(path.join(tasks, id + '.jsonl'), events.map(e => JSON.stringify(e)).join('\n') + '\n');
  const html = execFileSync(process.execPath, ['scripts/task-card/task-card.cjs', id],
    { cwd: root, env: { ...process.env, LOCALAPPDATA: local }, encoding: 'utf8' });
  assert.match(html, /^<!doctype html>/i);
  assert.match(html, /审核/);
  assert.match(html, /<strong>完成<\/strong>/);
  assert.ok(html.includes('antigravity-ide://local.codex-task-panel/task/' + id));
});

test('settings and review route', () => {
  const props = pkg.contributes.configuration.properties;
  const keys = ['execModel','execReasoningEffort','execServiceTier','planReviewModel','planReviewReasoningEffort',
    'planReviewServiceTier','verbosity','panelPollIntervalMs','cardSyncThrottleMs','filterByWorkspace','pwshPath','nodePath'];
  assert.deepEqual(Object.keys(props).sort(), keys.map(k => 'codexTasks.' + k).sort());
  for (const p of Object.values(props)) assert.doesNotMatch(p.markdownDescription || p.description, /规划|plan/i);
  for (const role of ['exec', 'planReview']) {
    assert.equal(props['codexTasks.' + role + 'Model'].default, '');
    assert.equal(props['codexTasks.' + role + 'ReasoningEffort'].default, '');
    assert.deepEqual(props['codexTasks.' + role + 'ReasoningEffort'].enum, ['', 'low', 'medium', 'high', 'xhigh']);
  }
  const chat = read(path.join(root,'chat.js'));
  assert.match(chat, /const planReview = \{ role: 'review'/);
  assert.match(chat, /\.\.\.planReview, label: '审核/);
  assert.match(read(path.join(root,'chat.html')), /roleOverride: option\.role/);
  assert.match(chat, /args\.push\('-RoleOverride', reply\.roleOverride\)/);
});

function resolveTestPwsh() {
  const settingsFile = path.join(process.env.APPDATA || '', 'Antigravity IDE/User/settings.json');
  let pwsh = process.env.CODEX_TASK_PANEL_PWSH;
  if (!pwsh && fs.existsSync(settingsFile)) {
    const source = read(settingsFile).replace(/^\uFEFF/, '');
    const json = source.replace(/"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//g,
      token => token.startsWith('"') ? token : ' ').replace(/"(?:\\.|[^"\\])*"|,(?=\s*[}\]])/g,
      token => token === ',' ? '' : token);
    const settings = JSON.parse(json);
    pwsh = settings['codexTasks.pwshPath'] || settings.codexTasks?.pwshPath;
  }
  return pwsh || 'pwsh';
}

test('empty role settings inherit CLI arguments in exec and native review', t => {
  const dir = temporary(t);
  const command = [
    ". ./scripts/panel-bridge.ps1",
    "$cfg = Resolve-CodexRoleConfig $env:LOCALAPPDATA exec",
    "$empty = @(Get-CodexModelArguments $cfg.model $cfg.effort $cfg.serviceTier '' $true)",
    "$exec = @(Get-CodexModelArguments $cfg.model $cfg.effort $cfg.serviceTier $cfg.verbosity $false)",
    "$review = @(Get-CodexModelArguments 'custom-model' high fast medium $true)",
    "ConvertTo-Json -Compress @{empty=$empty; exec=$exec; review=$review}"
  ].join('; ');
  const result = execFileSync(resolveTestPwsh(), ['-NoProfile', '-Command', command], {
    cwd: root, env: { ...process.env, APPDATA: dir, LOCALAPPDATA: dir }, encoding: 'utf8'
  });
  assert.deepEqual(JSON.parse(result), { empty: [], exec: ['-c', 'model_verbosity="low"'],
    review: ['-m', 'custom-model', '-c', 'review_model="custom-model"', '-c', 'model_reasoning_effort="high"',
      '-c', 'service_tier="fast"', '-c', 'model_verbosity="medium"'] });
});

test('VSIX contains exactly the runtime files', () => {
  const run = args => execFileSync(resolveTestPwsh(), ['-NoProfile', ...args],
    { cwd: root, encoding: 'utf8' }).trim();
  const archive = pkg.name + '-' + pkg.version + '.vsix';
  assert.ok(run(['-File','build-vsix.ps1']).includes('BUILT_VSIX=' + path.join(root, archive)));
  const entries = run(['-Command', "$z=[IO.Compression.ZipFile]::OpenRead('" + archive + "'); try { $z.Entries.FullName } finally { $z.Dispose() }"]);
  const runtime = ['package.json','extension.js','agent-integration.js','chat.js','chat.html','conversation.js','parent-conversations.js','task-tree.js','icon.svg',
    'LICENSE','README.md','vendor/markdown-it.min.js','vendor/markdown-it.LICENSE','scripts/invoke_codex.ps1',
    'scripts/panel-bridge.ps1','scripts/reply.ps1','scripts/task-card/task-card.cjs'];
  assert.deepEqual(entries.split(/\r?\n/).sort(),
    ['[Content_Types].xml','extension.vsixmanifest', ...runtime.map(n => 'extension/' + n)].sort());
});

const { parseAnnotationTitle, createParentResolver, extractFirstUserPrompt } = require('../parent-conversations');
const { buildTaskTree, formatGroupDescription } = require('../task-tree');
const { applyEvent } = require('../conversation');

test('annotation titles decode protobuf strings and UTF-8 bytes', () => {
  for (const title of ['English title', 'TPS 插件重构与统计功能']) {
    assert.equal(parseAnnotationTitle('title:" ' + title + ' " last_user_view_time:{}'), title);
  }
  assert.equal(parseAnnotationTitle(String.raw`title:"\"测试\"\\\n\r\t\346\265\213\350\257\225"`), '"测试"\\\n\r\t测试');
  assert.equal(parseAnnotationTitle('other_title:"ignored"'), '');
});

test('parent resolver indexes direct cards, prefers native IDs and refreshes titles', t => {
  const appDataDir = temporary(t);
  const resolver = createParentResolver({ appDataDir });
  resolver.refreshBrainIndex();
  const parent = randomUUID(), id = randomUUID(), nested = randomUUID();
  const dir = path.join(appDataDir, 'brain', parent);
  const logs = path.join(dir, '.system_generated', 'logs');
  fs.mkdirSync(logs, { recursive: true });
  fs.writeFileSync(path.join(dir, 'codex-task-' + id.toUpperCase() + '.html'), '');
  fs.writeFileSync(path.join(logs, 'codex-task-' + nested + '.html'), '');
  resolver.refreshBrainIndex();
  assert.equal(resolver.resolveParentId({ id, parentConversationId: ' OTHER ' }), 'other');
  assert.equal(resolver.resolveParentId({ id: id.toUpperCase() }), parent);
  assert.deepEqual(resolver.describeParent({ id: nested }), { id: '__ungrouped__', isGrouped: false, title: '独立会话' });
  assert.equal(resolver.resolveParentTitle(parent), 'AGY 会话 ' + parent.slice(0, 8));
  const transcript = path.join(logs, 'transcript.jsonl');
  const request = { type: 'USER_INPUT', content: '<USER_REQUEST>  hello\n world ' + '测'.repeat(50) + '</USER_REQUEST>' };
  fs.writeFileSync(transcript, '{}\n' + JSON.stringify(request));
  assert.equal(resolver.describeParent({ id }).title, 'hello world ' + '测'.repeat(28));
  fs.writeFileSync(transcript, JSON.stringify({ content: 'a'.repeat(16384) }) + '\n' + JSON.stringify(request));
  assert.equal(extractFirstUserPrompt(transcript), '');
  fs.mkdirSync(path.join(appDataDir, 'annotations'));
  const file = path.join(appDataDir, 'annotations', parent + '.pbtxt');
  fs.writeFileSync(file, 'title:"First"');
  assert.equal(resolver.resolveParentTitle(parent), 'First');
  fs.writeFileSync(file, 'title:"Second"');
  fs.utimesSync(file, new Date(1000), new Date(1000));
  assert.equal(resolver.resolveParentTitle(parent), 'Second');
});

function resolveParent(task) {
  const id = task.parentConversationId;
  return { id: id || '__ungrouped__', isGrouped: !!id, title: id || '独立会话' };
}

test('active roots and archived groups follow latest activity and reply transitions', () => {
  const tasks = ['running', 'done', 'error', 'disconnected'].map((status, i) =>
    ({ id: String(i), status, started: '2026-01-0' + (i + 1), parentConversationId: i === 3 ? 'B' : 'A' }));
  const tree = buildTaskTree(tasks, { resolveParent });
  assert.deepEqual(tree.roots.map(n => n.key), ['active:A', 'archive-root']);
  assert.deepEqual(tree.activeGroups[0].tasks, [tasks[0]]);
  assert.deepEqual(tree.roots[1].groups.map(g => g.key), ['archived:B', 'archived:A']);
  assert.deepEqual(tree.archivedGroups[1].tasks, [tasks[2], tasks[1]]);
  assert.equal(formatGroupDescription(tree.archivedGroups[1]), '1 已完成 · 1 失败');
  const task = applyEvent(null, { type: 'start', id: 'legacy', started: '2026-01-01' });
  assert.equal(task.updatedAt, task.started);
  applyEvent(task, { type: 'user', parentConversationId: 'A' });
  applyEvent(task, { type: 'end', status: 'done', timestamp: '2026-01-02' });
  assert.equal(buildTaskTree([task], { resolveParent }).archivedGroups[0].latestActivity, '2026-01-02');
  applyEvent(task, { type: 'user', parentConversationId: 'B', timestamp: '2026-01-03' });
  const resumed = buildTaskTree([task], { resolveParent });
  assert.deepEqual(resumed.roots.map(n => n.key), ['active:A']);
  assert.equal(resumed.activeGroups[0].latestActivity, '2026-01-03');
});

test('workspace filter includes running, direct paths and real parent siblings', () => {
  const workspace = path.resolve('project'), outside = workspace + '-other';
  const tasks = [
    { status: 'running', cwd: outside },
    { status: 'done', cwd: workspace, parentConversationId: 'A' },
    { status: 'done', cwd: outside, parentConversationId: 'A' },
    { status: 'error', addDir: [path.join(workspace, 'src')] },
    { status: 'done', cwd: outside }
  ];
  const tree = buildTaskTree(tasks, { resolveParent, workspaceFolders: [workspace], filterByWorkspace: true });
  assert.deepEqual(tree.activeGroups[0].tasks, [tasks[0]]);
  assert.deepEqual(tree.archivedGroups.flatMap(g => g.tasks), tasks.slice(1, 4));
});

test('launcher and reply events record the AGY parent', () => {
  const launch = read(path.join(root, 'scripts/invoke_codex.ps1'));
  assert.match(launch, /\$env:ANTIGRAVITY_CONVERSATION_ID\.Trim\(\)\.ToLowerInvariant\(\)/);
  assert.match(launch, /\$task\.parentConversationId = \$parentConversationId/);
  assert.match(read(path.join(root, 'scripts/panel-bridge.ps1')), /\$userEvent\.parentConversationId = \$Task\.parentConversationId/);
});

test('public defaults are portable and source files contain no machine-specific paths', () => {
  const props = pkg.contributes.configuration.properties;
  assert.equal(props['codexTasks.execModel'].default, '');
  assert.equal(props['codexTasks.planReviewModel'].default, '');
  assert.equal(props['codexTasks.pwshPath'].default, '');
  assert.equal(props['codexTasks.nodePath'].default, '');
  assert.deepEqual(props['codexTasks.execReasoningEffort'].enum, ['', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(props['codexTasks.planReviewReasoningEffort'].enum, ['', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(props['codexTasks.execServiceTier'].enum, ['default', 'fast']);
  assert.deepEqual(props['codexTasks.planReviewServiceTier'].enum, ['default', 'fast']);
  const machinePath = /[a-z]:[\\/]+users[\\/]+[^\\/\s"']+/i;
  const cacheRuntime = /\.cache[\\/]+codex/i;
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'vendor') scan(file);
      } else if (!entry.name.endsWith('.vsix')) {
        const source = read(file);
        assert.doesNotMatch(source, machinePath, path.relative(root, file));
        assert.doesNotMatch(source, cacheRuntime, path.relative(root, file));
      }
    }
  }
  scan(root);
});
