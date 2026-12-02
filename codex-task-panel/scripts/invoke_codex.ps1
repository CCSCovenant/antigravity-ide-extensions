[CmdletBinding()]
param(
    [ValidateSet('exec', 'plan', 'reply', 'review')]
    [string]$Mode = 'exec',

    [ValidateSet('', 'exec', 'plan', 'review')]
    [string]$Role = '',

    [string]$Title = '',
    [string]$Prompt = '',
    [string]$PromptFile = '',
    [string]$SessionId = '',
    [string]$Cwd = (Get-Location).Path,

    [ValidateSet('', 'read-only', 'workspace-write', 'danger-full-access')]
    [string]$Sandbox = '',

    [string[]]$AddDir = @(),
    [string]$Model = '',

    [ValidateSet('', 'low', 'medium', 'high', 'xhigh')]
    [string]$ReasoningEffort = '',

    [switch]$Uncommitted,
    [string]$BaseBranch = '',
    [string]$CommitSha = '',
    [switch]$Ephemeral,
    [string]$PanelReplyTaskId = '',
    [string]$OutFile = '',

    [ArgumentCompletions('default', 'fast')]
    [string]$ServiceTier = '',

    [ValidateSet('', 'low', 'medium', 'high')]
    [string]$Verbosity = ''
)

$ErrorActionPreference = 'Stop'
[ValidateSet('', 'default', 'fast')]
[string]$ServiceTier = if ($ServiceTier -in @('', 'default', 'fast')) { $ServiceTier } else { 'default' }
$utf8 = [Text.UTF8Encoding]::new($false)
[Console]::InputEncoding = $utf8
[Console]::OutputEncoding = $utf8
. (Join-Path $PSScriptRoot 'panel-bridge.ps1')

$promptText = $Prompt
if ($PromptFile) { $promptText = [IO.File]::ReadAllText((Resolve-Path -LiteralPath $PromptFile).Path, $utf8) }
if ($Mode -ne 'review' -and [string]::IsNullOrWhiteSpace($promptText)) {
    throw "Mode '$Mode' requires -Prompt or -PromptFile."
}
if ($Mode -eq 'reply' -and [string]::IsNullOrWhiteSpace($SessionId)) {
    throw "Mode 'reply' requires -SessionId <UUID> (or '--last')."
}

$resolvedCwd = (Resolve-Path -LiteralPath $Cwd).Path
$prior = if ($Mode -eq 'reply') { Get-CodexPriorTask $PanelReplyTaskId $SessionId }
$effectiveRole = if ($Role) { $Role }
                 elseif ($Mode -eq 'reply') { $prior.role ?? 'exec' }
                 else { $Mode }
$effectiveRole = $effectiveRole.ToLowerInvariant()
$effectiveSandbox = if ($Sandbox) { $Sandbox.ToLowerInvariant() }
                    elseif ($Mode -eq 'plan') { 'read-only' }
                    elseif ($Mode -eq 'reply' -and $prior.sandbox) { $prior.sandbox }
                    else { 'workspace-write' }

$cfg = Resolve-CodexRoleConfig $resolvedCwd $effectiveRole
if ($prior -and !$Role) {
    if ($prior.model) { $cfg.model = $prior.model }
    if ($prior.effort) { $cfg.effort = $prior.effort }
    if ($prior.serviceTier) { $cfg.serviceTier = $prior.serviceTier }
}
$resolvedModel = if ($Model.Trim()) { $Model.Trim() } else { $cfg.model }
$resolvedEffort = if ($ReasoningEffort) { $ReasoningEffort.ToLowerInvariant() } else { $cfg.effort }
$requestedTier = if ($ServiceTier) { $ServiceTier.ToLowerInvariant() } else { $cfg.serviceTier }
$resolvedServiceTier = if ($requestedTier -eq 'fast') { 'fast' } else { 'default' }
$resolvedVerbosity = if ($Verbosity) { $Verbosity.ToLowerInvariant() }
                     elseif ($prior.verbosity) { $prior.verbosity }
                     else { $cfg.verbosity }

$taskTitle = $Title.Trim()
if (!$taskTitle -and $PromptFile) {
    $heading = [regex]::Match($promptText, '(?m)^\s*#{1,6}[ \t]+([^\r\n]+)')
    $taskTitle = $heading.Groups[1].Value.Trim().TrimEnd('#').Trim()
    if (!$taskTitle -or $taskTitle -match '^(task|codex task|prompt|specification|technical specification|任务|任务说明|技术规范)[：:]?$') {
        $taskTitle = [IO.Path]::GetFileNameWithoutExtension($PromptFile)
    }
}
if (!$taskTitle -and $promptText.Trim()) {
    $firstLine = ($promptText.Trim() -split '\r?\n', 2)[0].Trim()
    $taskTitle = $firstLine.Substring(0, [Math]::Min(72, $firstLine.Length))
}
if (!$taskTitle) { $taskTitle = if ($effectiveRole -eq 'plan') { 'Codex review' } else { "Codex $effectiveRole" } }

$nativeReview = $false
$hasPrompt = ![string]::IsNullOrWhiteSpace($promptText)
if ($Mode -eq 'review') {
    $hasTarget = $Uncommitted -or $BaseBranch -or $CommitSha
    if (($hasTarget -or !$hasPrompt) -and (Get-Command git.exe -ErrorAction SilentlyContinue)) {
        $nativeReview = (git.exe -C $resolvedCwd rev-parse --is-inside-work-tree 2>$null) -eq 'true'
    }
    if (!$nativeReview) { $effectiveSandbox = 'read-only' }
}

$taskId = $prior.id ?? [guid]::NewGuid().ToString()
$parentConversationId = if ($env:ANTIGRAVITY_CONVERSATION_ID) { $env:ANTIGRAVITY_CONVERSATION_ID.Trim().ToLowerInvariant() } else { '' }
$task = @{
    type = 'start'; title = $taskTitle; role = $effectiveRole; cwd = $resolvedCwd; id = $taskId
    started = [datetime]::UtcNow.ToString('o'); ephemeral = [bool]$Ephemeral
    sandbox = $effectiveSandbox; model = $resolvedModel; effort = $resolvedEffort; addDir = @($AddDir)
    serviceTier = $resolvedServiceTier; verbosity = $resolvedVerbosity
}
if ($parentConversationId) { $task.parentConversationId = $parentConversationId }
$panelWriter = Open-CodexPanel $task $promptText ([bool]$prior)
$panelSucceeded = $false
$turnFailed = $false
try {
    Write-Output "[CODEX_TASK] $taskId | antigravity-ide://local.codex-task-panel/task/$taskId"
    Write-Output "[CODEX_CONFIG] role=$effectiveRole model=$resolvedModel effort=$resolvedEffort tier=$resolvedServiceTier verbosity=$resolvedVerbosity sandbox=$effectiveSandbox"

    $codexExe = (Get-Command codex.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
    if (!$codexExe) {
        $codexExe = (Get-ChildItem -Path "$env:LOCALAPPDATA/OpenAI/Codex/bin/*/codex.exe" -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTime -Descending | Select-Object -First 1).FullName
    }
    if (!$codexExe) { throw 'codex.exe not found in PATH or %LOCALAPPDATA%/OpenAI/Codex/bin.' }

    $tmpMsgFile = [IO.Path]::GetTempFileName()
    $cliArgs = @('-s', $effectiveSandbox, '-C', $resolvedCwd)
    foreach ($dir in $AddDir) {
        if (![string]::IsNullOrWhiteSpace($dir)) { $cliArgs += @('--add-dir', $dir) }
    }
    $cliArgs += 'exec'
    if ($Mode -eq 'reply') {
        $cliArgs += @('resume', '--skip-git-repo-check')
    }
    elseif ($nativeReview) {
        $cliArgs += 'review'
        if ($BaseBranch) { $cliArgs += @('--base', $BaseBranch) }
        if ($CommitSha) { $cliArgs += @('--commit', $CommitSha) }
        if ($Uncommitted -or !$hasTarget) { $cliArgs += '--uncommitted' }
        # Native review accepts one target. Additional review instructions go through configuration.
        if ($hasPrompt) { $cliArgs += @('-c', ('developer_instructions=' + (ConvertTo-Json -InputObject $promptText -Compress))) }
    }
    else {
        $cliArgs += '--skip-git-repo-check'
    }
    if ($Ephemeral) { $cliArgs += '--ephemeral' }
    $cliArgs += @(Get-CodexModelArguments $resolvedModel $resolvedEffort $resolvedServiceTier $resolvedVerbosity $nativeReview)
    $cliArgs += @('--json', '-o', $tmpMsgFile)
    if ($Mode -eq 'reply') { $cliArgs += $SessionId }
    if (!$nativeReview) { $cliArgs += '-' }

    $psi = [Diagnostics.ProcessStartInfo]::new($codexExe)
    $psi.WorkingDirectory = $resolvedCwd
    foreach ($arg in $cliArgs) { $psi.ArgumentList.Add($arg) }
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardInputEncoding = $utf8
    $psi.StandardOutputEncoding = $utf8
    $psi.StandardErrorEncoding = $utf8
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    if (!(Get-Command rg.exe -ErrorAction SilentlyContinue)) {
        foreach ($rgDir in @(
            "$env:LOCALAPPDATA\Programs\Antigravity IDE\resources\app\node_modules\@vscode\ripgrep\bin"
            "$env:LOCALAPPDATA\Programs\Antigravity IDE\_\resources\app\node_modules\@vscode\ripgrep\bin"
        )) {
            if (Test-Path -LiteralPath (Join-Path $rgDir 'rg.exe') -PathType Leaf) {
                $psi.Environment['PATH'] = "$rgDir;$env:PATH"
                break
            }
        }
    }
    $proc = [Diagnostics.Process]::Start($psi)
    $stderrTask = $proc.StandardError.ReadToEndAsync()
    if (!$nativeReview) {
        $cliPrompt = if ($hasPrompt) { $promptText } else { '以只读方式审查当前目录的代码，按优先级报告发现的问题。' }
        $proc.StandardInput.Write($cliPrompt)
    }
    $proc.StandardInput.Close()

    $lastAgentText = ''
    while ($null -ne ($line = $proc.StandardOutput.ReadLine())) {
        if (!$line.StartsWith('{')) { continue }
        $event = ConvertFrom-Json -InputObject $line
        switch ($event.type) {
            'thread.started' {
                Write-CodexPanelEvent $panelWriter @{
                    type = 'session'; id = $event.thread_id; sandbox = $effectiveSandbox
                    model = $resolvedModel; effort = $resolvedEffort
                    serviceTier = $resolvedServiceTier; verbosity = $resolvedVerbosity
                }
                Write-Output "[CODEX_SESSION_ID] $($event.thread_id)"
            }
            'turn.started' { Write-Output '[Codex] 开始处理任务' }
            'turn.failed' { $turnFailed = $true }
            'turn.completed' {
                if ($event.usage) {
                    $usage = $event.usage
                    Write-CodexPanelEvent $panelWriter @{
                        type = 'usage'; inputTokens = $usage.input_tokens
                        cachedInputTokens = $usage.cached_input_tokens; outputTokens = $usage.output_tokens
                    }
                    Sync-CodexTaskCard $taskId -ThrottleMs $cfg.cardSyncThrottleMs -NodePath $cfg.nodePath
                    Write-Output "[CODEX_USAGE] in=$($usage.input_tokens) (cached=$($usage.cached_input_tokens)), out=$($usage.output_tokens)"
                }
            }
        }

        $step = Get-CodexPanelStep $event
        if (!$step) { continue }
        Write-CodexPanelEvent $panelWriter $step
        if ($step.kind -eq 'agent_message' -and $event.type -eq 'item.completed') {
            $lastAgentText = $step.title
            Write-Output "[Codex 进度] $($step.title.Trim())"
            Sync-CodexTaskCard $taskId -Force -ThrottleMs $cfg.cardSyncThrottleMs -NodePath $cfg.nodePath
        }
        else {
            Sync-CodexTaskCard $taskId -ThrottleMs $cfg.cardSyncThrottleMs -NodePath $cfg.nodePath
        }
        if ($step.kind -eq 'error' -or ($step.kind -eq 'command_execution' -and $event.type -eq 'item.started') -or
            ($step.kind -in @('command_execution', 'file_change', 'web_search', 'mcp_tool_call') -and $event.type -eq 'item.completed')) {
            $summary = ($step.title -replace '\s+', ' ').Trim()
            $summary = $summary.Substring(0, [Math]::Min(240, $summary.Length))
            $label = if ($step.kind -eq 'command_execution') {
                if ($event.type -eq 'item.started') { '执行命令' } else { "命令 · $($step.detail)" }
            } elseif ($step.kind -eq 'mcp_tool_call') { 'MCP' } elseif ($step.kind -eq 'file_change') { '文件变更' }
            Write-Output ("[Codex] " + ("$label $summary".Trim()))
        }
    }

    $proc.WaitForExit()
    $stderr = $stderrTask.GetAwaiter().GetResult()
    if ($proc.ExitCode -ne 0 -or $turnFailed) {
        if ($stderr.Trim()) { [Console]::Error.WriteLine($stderr.TrimEnd()) }
        throw "Codex turn failed (exit code $($proc.ExitCode))."
    }
    $final = [IO.File]::ReadAllText($tmpMsgFile, $utf8)
    if (!$final) { $final = $lastAgentText }
    if ($final -and $final.TrimEnd() -cne $lastAgentText.TrimEnd()) {
        Write-CodexPanelEvent $panelWriter @{
            type = 'step'; kind = 'agent_message'; id = [guid]::NewGuid().ToString(); title = $final; status = 'done'
        }
    }
    if ($OutFile) {
        $outputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutFile)
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($outputPath))
        [IO.File]::WriteAllText($outputPath, $final, $utf8)
    }
    Write-Output '=== CODEX_RESPONSE_BEGIN ==='
    Write-Output $final.TrimEnd()
    Write-Output '=== CODEX_RESPONSE_END ==='
    $panelSucceeded = $true
}
catch {
    if (!$turnFailed) {
        Write-CodexPanelEvent $panelWriter (Get-CodexPanelStep @{ type = 'error'; message = $_.Exception.Message })
    }
    throw
}
finally {
    try {
        $status = if ($panelSucceeded) { 'done' } else { 'error' }
        Write-CodexPanelEvent $panelWriter @{ type = 'end'; status = $status; finished = [datetime]::UtcNow.ToString('o') }
    }
    finally {
        $panelWriter.Dispose()
        Sync-CodexTaskCard $taskId -Force -ThrottleMs $cfg.cardSyncThrottleMs -NodePath $cfg.nodePath
        if ($proc) { $proc.Dispose() }
        if ($tmpMsgFile) { [IO.File]::Delete($tmpMsgFile) }
    }
}
