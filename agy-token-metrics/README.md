# AGY Token Metrics

在 Antigravity IDE 的状态栏查看最近一步的上下文占用、缓存命中率、会话累计 Token 和周成本估算。点击状态栏打开统计面板，可将面板拖到编辑器侧边并排查看。

扩展从用户主目录下的 `.gemini/antigravity/brain` 和 `.gemini/antigravity-cli/brain` 读取本地会话轨迹。面板按会话、模型和日期汇总新增输入、缓存读取和输出 Token，支持筛选主会话、查看各步上下文变化和峰值。上下文占用按本步新增输入与缓存读取之和除以模型窗口计算。

## 成本估算与自定义模型

每一步的美元估算为三类 Token 分别乘以对应的每百万 Token 费率，再求和。内置目录包括 Gemini 2.5 Pro、Gemini 2.5 Flash、Claude Opus、Sonnet、Haiku 和 GPT/o 系列。面板的「当前模型估算费率」列出正在使用的参考估算价、配额池和上下文窗口。

在 `~/.gemini/antigravity/token-metrics-pricing.json` 创建本机费率文件，例如：

```json
{
  "version": 1,
  "models": [
    {
      "model": "my-custom-model",
      "pattern": "^my-custom",
      "pool": "gemini",
      "contextLimitTokens": 1000000,
      "inputPerM": 4,
      "cacheReadPerM": 0.2,
      "outputPerM": 20,
      "tierLabel": "自定义费率"
    }
  ]
}
```

`pool` 可选 `gemini` 或 `claude_gpt`。自定义正则表达式按文件顺序匹配，忽略大小写，优先于内置规则。路径优先级依次为设置 `agyTokenMetrics.customPricingPath`、环境变量 `AGY_TOKEN_METRICS_PRICING_FILE`、默认路径。修改文件后，扩展在下次刷新时重新估算。文件缺失或 JSON 无效时使用内置目录。

## 配额校准

安装并登录 AGY CLI 后，扩展可读取 `/usage` 的剩余百分比与重置倒计时，也可在面板中点击「主动校准配额」。面板用同一周期的本地成本估算除以已用比例，推算每个池的周额度。缺少校准时显示近七天的本地统计。可通过 `agyTokenMetrics.cliPath` 指定 CLI，通过 `agyTokenMetrics.pollIntervalMs` 调整轮询间隔。

## 测试、构建与安装

在 Windows、macOS 或 Linux 上，从本目录运行以下命令。测试需要 Node.js 20.11 或更高版本，以使用 `node:test` 模拟计时器。构建需要 PowerShell 7。

```sh
node --test test/plugin.test.js
pwsh -NoProfile -File build-vsix.ps1
```

在 IDE 的扩展菜单选择 **Install from VSIX…**，打开 `agy-token-metrics-0.4.0.vsix`。已有 VSIX 时可直接安装。

许可证见 [MIT LICENSE](LICENSE)。
