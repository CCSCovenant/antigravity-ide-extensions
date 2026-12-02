param([switch]$SkipBuild, [string]$NodePath)
$ErrorActionPreference = 'Stop'
if (!$SkipBuild) { & (Join-Path $PSScriptRoot 'build-vsix.ps1') }
$pkg = Get-Content -Raw -Encoding utf8 (Join-Path $PSScriptRoot 'package.json') | ConvertFrom-Json
$vsix = Join-Path $PSScriptRoot "$($pkg.name)-$($pkg.version).vsix"
$cli = (Get-Command antigravity-ide.cmd -ErrorAction SilentlyContinue).Source
if (!$cli) { $cli = Join-Path $env:LOCALAPPDATA 'Programs\Antigravity IDE\bin\antigravity-ide.cmd' }
& $cli --install-extension $vsix --force
if ($LASTEXITCODE -ne 0) { throw "Extension installation failed ($LASTEXITCODE)" }
$installed = Join-Path $HOME ".antigravity-ide/extensions/$($pkg.publisher).$($pkg.name)-$($pkg.version)"
. (Join-Path $PSScriptRoot 'scripts/panel-bridge.ps1')
$settings = Read-JsoncFile (Join-Path $env:APPDATA 'Antigravity IDE/User/settings.json')
$configNode = $settings.'codexTasks.nodePath' ?? $settings.codexTasks.nodePath
$configPwsh = $settings.'codexTasks.pwshPath' ?? $settings.codexTasks.pwshPath
$node = @($NodePath, $env:CODEX_TASK_PANEL_NODE, $configNode) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
$commandNode = [string]$node
foreach ($name in 'node.exe', 'node') {
    if ($node) { break }
    $node = (Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
}
if (!$node) { throw 'Node.js executable not found' }
& $node (Join-Path $installed 'agent-integration.js') sync $installed $pkg.version ([string]$configPwsh) $commandNode
if ($LASTEXITCODE -ne 0) { throw "Agent integration sync failed ($LASTEXITCODE)" }
