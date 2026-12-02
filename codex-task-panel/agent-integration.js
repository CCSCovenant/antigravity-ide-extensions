const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const managedBy = 'local.codex-task-panel';
const marker = '.managed-by-extension.json';
const json = value => JSON.stringify(value, null, 2) + '\n';

function getDefaultPluginDir(homeDir = os.homedir()) {
  return path.join(homeDir, '.gemini', 'config', 'plugins', 'codex-subagents');
}

function renderAgentFiles(extensionPath, version, { pwshPath = '', nodePath = '' } = {}) {
  const quote = value => '"' + value.replace(/[`$"]/g, character => '`' + character) + '"';
  const script = relative => quote(path.win32.join(extensionPath, 'scripts', relative));
  const runner = (pwshPath ? '& ' + quote(pwshPath) : 'pwsh') + ' -NoProfile -File ' + script('invoke_codex.ps1');
  const card = (nodePath ? '& ' + quote(nodePath) : 'node') + ' ' + script('task-card/task-card.cjs') + ' "<taskId>"';
  const workflow = [
    '主 Agent 负责问题定性、规划、顶层架构和接口契约，将约定写入会话 `scratch/*.md`。为保留主会话上下文，职责清晰的调查、代码或日志溯源、具体编码与代码审查直接交给 Codex 子代理。',
    '主 Agent 通过 `run_command` 直接运行扩展内唯一的脚本，配合 `WaitMsBeforeAsync` 异步唤醒。严禁使用 `define_subagent` 或 `invoke_subagent` 套壳转发。独立调查可以并发；并行编码时，为每个子代理指定互不重叠的写入文件。',
    '始终传入简短的 `-Title`。编码与调查使用 `-Mode exec`，只读调查和溯源加 `-Sandbox read-only`。代码审查使用 `-Mode review`。续聊使用 `-Mode reply -SessionId <UUID>`，会话 UUID 取自 `[CODEX_SESSION_ID]`。长指令可写入 UTF-8 文件并传入 `-PromptFile`。',
    '在 IDE 按 `Ctrl+,` 搜索 **Codex** 设置执行模型与审核模型。默认省略 `-Model`、`-ReasoningEffort`、`-ServiceTier`、`-Verbosity`，仅在用户明确要求时单次覆盖。',
    '将示例路径、标题、指令和 UUID 替换为当前任务的值。',
    '~~~powershell\n' + [
      runner + ' -Mode exec -Title "调查日志" -Cwd "<workspace>" -Sandbox read-only -Prompt "追踪日志中的失败原因"',
      runner + ' -Mode exec -Title "实现接口" -Cwd "<workspace>" -PromptFile "<spec.md>"',
      runner + ' -Mode review -Title "审核改动" -Cwd "<workspace>" -Uncommitted',
      runner + ' -Mode reply -Title "继续调查" -Cwd "<workspace>" -SessionId "<UUID>" -Prompt "继续追踪调用方"'
    ].join('\n') + '\n~~~',
    '取得 `[CODEX_TASK] <taskId> | antigravity-ide://local.codex-task-panel/task/<taskId>` 后，必须用下列命令生成 HTML。使用 Gemini 原生文件工具将标准输出原样写入会话产物 `codex-task-<taskId>.html`，设置 `UserFacing=true, RequestFeedback=false`，通过 `<agent-embed src="file:///<产物绝对路径>"></agent-embed>` 内嵌展示。',
    '~~~powershell\n' + card + '\n~~~',
    '审查意见中的极端边界条件应结合用户核心意图与系统简洁性取舍，避免为低概率场景过度设计。',
    '当任务边界与接口契约清晰，且子任务正常完结（无报错或契约变更）时，跳过逐笔 Diff 审查和重复中间验收，仅对合拢后的组合功能做端到端验收。'
  ].join('\n\n') + '\n';
  return {
    'plugin.json': json({ name: 'codex-subagents', displayName: 'Codex Subagents', version,
      description: '由 Antigravity IDE 扩展 local.codex-task-panel 自动托管：提供 Codex 子代理协同准则与 codex-cli 技能，支持多代理并行调查/溯源、编码执行与代码审查。' }),
    'rules/AGENTS.md': '# Codex 子代理协同准则\n\n' + workflow,
    'skills/codex-cli/SKILL.md': '---\nname: codex-cli\ndescription: 调用 Codex 子代理执行调查、编码与代码审查，并展示会话任务卡。\n---\n\n# Codex CLI 工作流\n\n' + workflow,
    [marker]: json({ managedBy, version, extensionPath })
  };
}

function readOptional(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
}

function syncAgentIntegration({ extensionPath, version, homeDir, pwshPath, nodePath }) {
  const pluginDir = getDefaultPluginDir(homeDir);
  const updatedFiles = [], skippedFiles = [];
  for (const [name, content] of Object.entries(renderAgentFiles(extensionPath, version, { pwshPath, nodePath }))) {
    const file = path.join(pluginDir, name);
    if (readOptional(file) === content) {
      skippedFiles.push(name);
      continue;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temp, content);
      fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
    updatedFiles.push(name);
  }
  return { pluginDir, updatedFiles, skippedFiles };
}

function cleanAgentIntegration({ homeDir } = {}) {
  const pluginDir = getDefaultPluginDir(homeDir);
  const metadata = readOptional(path.join(pluginDir, marker));
  if (!metadata || JSON.parse(metadata)?.managedBy !== managedBy)
    return { removed: false, pluginDir, reason: '未找到扩展托管标记：' + pluginDir };
  fs.rmSync(pluginDir, { recursive: true });
  return { removed: true, pluginDir };
}

module.exports = { getDefaultPluginDir, renderAgentFiles, syncAgentIntegration, cleanAgentIntegration };

if (require.main === module) {
  const [command, extensionPath, version, pwshPath, nodePath] = process.argv.slice(2);
  if (command === 'sync' && extensionPath && version)
    console.log(json(syncAgentIntegration({ extensionPath, version, pwshPath, nodePath })));
  else if (command === 'clean') console.log(json(cleanAgentIntegration()));
  else throw Error('Usage: node agent-integration.js sync <extensionPath> <version> | clean');
}
