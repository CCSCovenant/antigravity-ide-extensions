# Antigravity IDE Extensions

A collection of open-source extensions for **Antigravity IDE** (VS Code–based), providing native sidebar panels for Codex CLI subagent orchestration and local token/quota observability.

## Extensions

| Extension | Description | Platform | Docs |
| :--- | :--- | :--- | :--- |
| **[Codex Subagents (`codex-task-panel`)](./codex-task-panel/)** | Manage Codex CLI subagents (`exec` / `review` / `reply`) with an active-first sidebar grouped by Antigravity parent conversation, collapsed archived history, in-chat HTML task cards, and managed AGY plugin integration. | Windows (PowerShell 7 + Node.js) | [README](./codex-task-panel/README.md) |
| **[AGY Token Metrics (`agy-token-metrics`)](./agy-token-metrics/)** | Status bar and sidebar dashboard for Antigravity conversation context usage, per-model token breakdown (input / cache read / output), configurable pricing catalog, and optional `/usage` quota calibration. | Windows / macOS / Linux | [README](./agy-token-metrics/README.md) |

## Quick Install

### Option 1: Install prebuilt `.vsix` from GitHub Releases
Download the `.vsix` files from the [Releases](https://github.com/CCSCovenant/antigravity-ide-extensions/releases) page, then install in Antigravity IDE via:
- Command Palette (`Ctrl+Shift+P`) → **Extensions: Install from VSIX...**, or
- CLI:
  ```powershell
  antigravity-ide --install-extension codex-task-panel-<version>.vsix --force
  antigravity-ide --install-extension agy-token-metrics-<version>.vsix --force
  ```

### Option 2: Build from source
Each extension directory includes a zero-dependency PowerShell packager (`build-vsix.ps1`) and Node built-in test suite (`node --test test/plugin.test.js`). See each extension's README for details.

## License

MIT License — see [LICENSE](./LICENSE). Third-party notices are preserved under `vendor/` directories (e.g. `markdown-it`).
