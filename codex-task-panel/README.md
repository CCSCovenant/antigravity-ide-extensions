# Codex Subagents

v2.1.0 的任务进度侧栏按 AGY 父会话分组，默认展开运行中的任务。完成、失败和断开的任务收在「已归档会话」中，按最近活动排序。侧栏过滤按钮可按当前工作区筛选归档任务，运行中的任务始终可见。

在 Antigravity IDE 活动栏查看 Codex 执行与审核任务，打开对话、续聊或在右侧标签页跟踪进度。按 `Ctrl+,` 搜索 **Codex** 可设置两个角色的模型、推理强度与服务档位。

## 构建与安装

在包含本扩展 package.json 的目录运行 `node --test test/plugin.test.js` 验证插件投影、任务卡与打包内容。运行 `pwsh -NoProfile -File build-vsix.ps1` 生成 VSIX。

运行 `pwsh -NoProfile -File install-vsix.ps1 -SkipBuild` 安装已构建的 VSIX 并立即同步 Agent 集成。省略 `-SkipBuild` 会先重新构建。

扩展激活时将插件清单、规则、技能与托管标记同步到 `~/.gemini/config/plugins/codex-subagents/`。生成的命令直接引用已安装扩展内的脚本。可从命令面板运行 **Codex: 重新同步 Agent 集成**，或在卸载前运行 **Codex: 清理 Agent 集成（卸载前）**。

## 运行环境与配置

本扩展面向 Windows，需要 Antigravity IDE、PowerShell 7、Node.js 和已配置的 OpenAI Codex CLI（`codex.exe`）。对话内的 HTML 任务卡使用 Tailwind CSS CDN，加载该样式需要网络连接。

在 IDE 设置中搜索 `codexTasks`。下表各项均使用 `codexTasks.` 前缀。

| 设置 | 默认值 | 用途 |
| --- | --- | --- |
| `execModel` / `planReviewModel` | 空 | 执行 / 审核模型 ID。留空继承 `~/.codex/config.toml`。 |
| `execReasoningEffort` / `planReviewReasoningEffort` | 空 | 留空继承 CLI 配置，或选择 `low`、`medium`、`high`、`xhigh`。 |
| `execServiceTier` / `planReviewServiceTier` | `default` | `default` 继承 CLI 档位，`fast` 显式启用快速档位。 |
| `verbosity` | `low` | 输出详略度，支持空值（继承）、`low`、`medium`、`high`。 |
| `panelPollIntervalMs` | `800` | 侧栏轮询间隔（毫秒）。 |
| `cardSyncThrottleMs` | `1200` | 任务卡更新的最短间隔（毫秒）。 |
| `filterByWorkspace` | `false` | 按当前工作区筛选归档任务。 |
| `pwshPath` / `nodePath` | 空 | 可执行文件的绝对路径。留空时可通过环境变量 `CODEX_TASK_PANEL_PWSH` / `CODEX_TASK_PANEL_NODE` 指定，否则通过 PATH 查找。 |
