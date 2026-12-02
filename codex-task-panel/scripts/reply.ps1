param(
    [Parameter(Mandatory)]
    [guid]$TaskId,
    [Parameter(Mandatory)]
    [string]$PromptFile,

    [string]$ModelOverride = '',
    [ValidateSet('', 'low', 'medium', 'high', 'xhigh')]
    [string]$EffortOverride = '',
    [ValidateSet('', 'exec', 'plan', 'review')]
    [string]$RoleOverride = '',
    [ArgumentCompletions('default', 'fast')]
    [string]$ServiceTierOverride = ''
)

$ErrorActionPreference = 'Stop'
[ValidateSet('', 'default', 'fast')]
[string]$ServiceTierOverride = if ($ServiceTierOverride -in @('', 'default', 'fast')) { $ServiceTierOverride } else { 'default' }
$log = Join-Path $env:LOCALAPPDATA "CodexTaskPanel/tasks/$TaskId.jsonl"
$events = Get-Content -LiteralPath $log -Encoding utf8 | ForEach-Object {
    if ($_.Trim()) { ConvertFrom-Json -InputObject $_ }
}
$task = $events | Where-Object type -eq 'start' | Select-Object -First 1
$session = $events | Where-Object type -eq 'session' | Select-Object -Last 1
$activity = $events | Where-Object type -in @('start', 'user', 'end') | Select-Object -Last 1
$writerExited = $activity.type -eq 'user' -and $activity.ownerPid -and
    !(Get-Process -Id $activity.ownerPid -ErrorAction SilentlyContinue)
if (!$task -or $task.ephemeral -or !$session.id -or ($activity.type -ne 'end' -and !$writerExited)) {
    throw '此任务当前无法继续对话。'
}

$reply = @{
    Mode = 'reply'; SessionId = $session.id; PanelReplyTaskId = $TaskId.ToString()
    Cwd = $task.cwd; AddDir = @($task.addDir | Where-Object { $_ }); PromptFile = $PromptFile
    Model = $ModelOverride; ReasoningEffort = $EffortOverride; ServiceTier = $ServiceTierOverride; Role = $RoleOverride
}
& (Join-Path $PSScriptRoot 'invoke_codex.ps1') @reply
