$codexTaskFolder = Join-Path $env:LOCALAPPDATA 'CodexTaskPanel/tasks'
$script:lastCardSyncTick = 0L

function Read-JsoncFile([string]$Path) {
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    $source = [IO.File]::ReadAllText($Path)
    $json = [Text.StringBuilder]::new()
    $inString = $false
    $escaped = $false
    $pendingComma = -1
    for ($i = 0; $i -lt $source.Length; $i++) {
        $char = $source[$i]
        if ($inString) {
            [void]$json.Append($char)
            if ($escaped) { $escaped = $false }
            elseif ($char -eq '\') { $escaped = $true }
            elseif ($char -eq '"') { $inString = $false }
            continue
        }
        if ($char -eq '/' -and $i + 1 -lt $source.Length) {
            if ($source[$i + 1] -eq '/') {
                while ($i + 1 -lt $source.Length -and $source[$i + 1] -notin @("`r", "`n")) { $i++ }
                [void]$json.Append(' ')
                continue
            }
            if ($source[$i + 1] -eq '*') {
                $end = $source.IndexOf('*/', $i + 2, [StringComparison]::Ordinal)
                if ($end -lt 0) { throw "Unterminated JSONC block comment in $Path" }
                $i = $end + 1
                [void]$json.Append(' ')
                continue
            }
        }
        if (![char]::IsWhiteSpace($char)) {
            if ($pendingComma -ge 0 -and $char -in @('}', ']')) { [void]$json.Remove($pendingComma, 1) }
            $pendingComma = if ($char -eq ',') { $json.Length } else { -1 }
            $inString = $char -eq '"'
        }
        [void]$json.Append($char)
    }
    ConvertFrom-Json -InputObject $json.ToString() -AsHashtable
}

function Resolve-CodexRoleConfig([string]$Folder, [string]$Role) {
    $cfg = @{
        execModel = ''
        execReasoningEffort = ''
        execServiceTier = 'default'
        planReviewModel = ''
        planReviewReasoningEffort = ''
        planReviewServiceTier = 'default'
        verbosity = 'low'
        nodePath = ''
        pwshPath = ''
        panelPollIntervalMs = 800
        cardSyncThrottleMs = 1200
    }
    $efforts = @('', 'low', 'medium', 'high', 'xhigh')
    $allowed = @{
        execReasoningEffort = $efforts
        planReviewReasoningEffort = $efforts
        execServiceTier = @('', 'default', 'fast')
        planReviewServiceTier = @('', 'default', 'fast')
        verbosity = @('', 'low', 'medium', 'high')
    }
    $minimum = @{ panelPollIntervalMs = 250; cardSyncThrottleMs = 300 }
    $sources = @(
        (Join-Path $env:LOCALAPPDATA 'CodexTaskPanel/config.json')
        (Join-Path $env:APPDATA 'Antigravity IDE/User/settings.json')
    )
    for ($dir = [IO.DirectoryInfo]::new($Folder); $dir; $dir = $dir.Parent) {
        $settings = Join-Path $dir.FullName '.vscode/settings.json'
        if (Test-Path -LiteralPath $settings -PathType Leaf) {
            $sources += $settings
            break
        }
        if (Test-Path -LiteralPath (Join-Path $dir.FullName '.git')) { break }
    }
    foreach ($source in $sources) {
        $settings = Read-JsoncFile $source
        if (!$settings) { continue }
        foreach ($key in @($cfg.Keys)) {
            $value = $settings."codexTasks.$key" ?? $settings.codexTasks.$key
            if ($source -eq $sources[0]) { $value = $value ?? $settings.$key }
            if ($minimum.ContainsKey($key)) {
                if ($value -is [int] -or $value -is [long] -or $value -is [double]) {
                    $clamped = [Math]::Clamp([double]$value, [double]$minimum[$key], 5000.0)
                    $cfg[$key] = [int][Math]::Truncate($clamped)
                }
                continue
            }
            if ($value -isnot [string]) { continue }
            $value = $value.Trim()
            if ($key.EndsWith('ServiceTier') -and $value -notin @('', 'default', 'fast')) { $value = 'default' }
            if ($allowed.ContainsKey($key) -and $value -cnotin $allowed[$key]) { continue }
            $cfg[$key] = $value
        }
    }
    $prefix = if ($Role -eq 'exec') { 'exec' } else { 'planReview' }
    @{
        model = $cfg["${prefix}Model"]; effort = $cfg["${prefix}ReasoningEffort"]
        serviceTier = $cfg["${prefix}ServiceTier"]; verbosity = $cfg.verbosity
        nodePath = $cfg.nodePath; pwshPath = $cfg.pwshPath
        cardSyncThrottleMs = $cfg.cardSyncThrottleMs
    }
}

function Get-CodexModelArguments([string]$Model, [string]$Effort, [string]$ServiceTier, [string]$Verbosity, [bool]$NativeReview) {
    if ($Model) {
        '-m', $Model
        if ($NativeReview) { '-c', ('review_model=' + (ConvertTo-Json -InputObject $Model -Compress)) }
    }
    if ($Effort) { '-c', ('model_reasoning_effort="{0}"' -f $Effort) }
    if ($ServiceTier -eq 'fast') { '-c', 'service_tier="fast"' }
    if ($Verbosity) { '-c', ('model_verbosity="{0}"' -f $Verbosity) }
}

function Get-CodexPriorTask([string]$TaskId, [string]$SessionId) {
    $parsedSession = [guid]::Empty
    if ($TaskId) {
        $TaskId = ([guid]$TaskId).ToString()
        $files = @(Get-Item -LiteralPath (Join-Path $codexTaskFolder "$TaskId.jsonl"))
    }
    elseif ([guid]::TryParse($SessionId, [ref]$parsedSession) -and (Test-Path -LiteralPath $codexTaskFolder)) {
        $SessionId = $parsedSession.ToString()
        $files = @(Get-ChildItem -LiteralPath $codexTaskFolder -Filter '*.jsonl' -File |
            Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 50)
    }
    foreach ($file in $files) {
        $metadata = @{ id = $file.BaseName; role = 'exec' }
        $matched = [bool]$TaskId
        $reader = [IO.StreamReader]::new([IO.File]::Open($file.FullName, 'Open', 'Read', 'ReadWrite'))
        try {
            while ($null -ne ($line = $reader.ReadLine())) {
                if ($line -notmatch '"type"\s*:\s*"(?:start|session|user)"') { continue }
                $event = ConvertFrom-Json -InputObject $line -ErrorAction Ignore
                if ($event.type -eq 'session' -and $event.id -eq $SessionId) { $matched = $true }
                foreach ($key in @('role', 'sandbox', 'model', 'effort', 'serviceTier', 'verbosity')) {
                    if ($event.$key) { $metadata[$key] = $event.$key }
                }
            }
        }
        finally { $reader.Dispose() }
        if ($matched) { return $metadata }
    }
}

function Write-CodexPanelEvent($Writer, [hashtable]$Event) {
    $Writer.WriteLine((ConvertTo-Json -InputObject $Event -Depth 6 -Compress))
}

function Sync-CodexTaskCard([string]$TaskId, [switch]$Force, [int]$ThrottleMs = 1200, [string]$NodePath) {
    if (!$Force -and ([Environment]::TickCount64 - $script:lastCardSyncTick) -lt $ThrottleMs) { return }

    try {
        $brain = Join-Path $HOME '.gemini/antigravity/brain'
        $cardName = "codex-task-$TaskId.html"
        $cards = if ($env:ANTIGRAVITY_CONVERSATION_ID) {
            Get-Item -LiteralPath (Join-Path $brain "$env:ANTIGRAVITY_CONVERSATION_ID/$cardName") -ErrorAction SilentlyContinue
        }
        if (!$cards -or $cards.PSIsContainer) {
            $cards = Get-Item -Path (Join-Path $brain "*/$cardName") -ErrorAction SilentlyContinue |
                Where-Object { !$_.PSIsContainer }
        }
        if (!$cards) { return }

        $nodeExe = @($NodePath, $env:CODEX_TASK_PANEL_NODE) | Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
        foreach ($name in 'node.exe', 'node') {
            if ($nodeExe) { break }
            $nodeExe = (Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        }
        if (!$nodeExe) { return }
        $taskCardScript = Join-Path $PSScriptRoot 'task-card/task-card.cjs'
        $previousEncoding = [Console]::OutputEncoding
        try {
            [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
            $html = (& $nodeExe $taskCardScript $TaskId 2>$null) -join "`n"
            if ($LASTEXITCODE -ne 0 -or !$html.StartsWith('<!doctype html>')) { return }
        }
        finally { [Console]::OutputEncoding = $previousEncoding }

        foreach ($card in $cards) {
            $tmpCard = "$($card.FullName).$([guid]::NewGuid()).tmp"
            try {
                [IO.File]::WriteAllText($tmpCard, $html + "`n")
                Move-Item -LiteralPath $tmpCard -Destination $card.FullName -Force -ErrorAction Stop
                $script:lastCardSyncTick = [Environment]::TickCount64
            }
            catch { }
            finally { [IO.File]::Delete($tmpCard) }
        }
    }
    catch { }
}

function Open-CodexPanel([hashtable]$Task, [string]$PromptText, [bool]$Append) {
    [void][IO.Directory]::CreateDirectory($codexTaskFolder)
    $path = Join-Path $codexTaskFolder "$($Task.id).jsonl"
    $mode = if ($Append) { 'Append' } else { 'CreateNew' }
    $stream = [IO.FileStream]::new($path, $mode, 'Write', 'Read')
    $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
    $writer.AutoFlush = $true
    try {
        if (!$Append) { Write-CodexPanelEvent $writer $Task }
        $userEvent = @{
            type = 'user'; ownerPid = $PID; id = [guid]::NewGuid().ToString()
            title = $PromptText; role = $Task.role; model = $Task.model; effort = $Task.effort
            serviceTier = $Task.serviceTier; verbosity = $Task.verbosity
            timestamp = [datetime]::UtcNow.ToString('o')
        }
        if ($Task.parentConversationId) { $userEvent.parentConversationId = $Task.parentConversationId }
        Write-CodexPanelEvent $writer $userEvent
    }
    catch {
        $writer.Dispose()
        throw
    }
    return $writer
}

function Get-CodexPanelStep($Event) {
    if ($Event.type -in @('turn.failed', 'error')) {
        return @{
            type = 'step'; kind = 'error'; id = [guid]::NewGuid().ToString()
            title = [string]($Event.error.message ?? $Event.message ?? 'Codex 执行失败'); status = 'error'
        }
    }
    if ($Event.type -notin @('item.started', 'item.updated', 'item.completed')) { return }
    $item = $Event.item
    $step = @{ type = 'step'; kind = $item.type; id = $item.id }
    $step.title = switch ($item.type) {
        'reasoning' {
            $summary = $item.text ?? ($item.summary -join ' ')
            $line = ($summary.Trim() -split '\r?\n', 2)[0]
            if ($line) { $line.Substring(0, [Math]::Min(240, $line.Length)) } else { '推理' }
        }
        'command_execution' {
            $step.exitCode = $item.exit_code
            $step.detail = if ($null -ne $item.exit_code) { "退出码 $($item.exit_code)" } else { '运行中' }
            $item.command
        }
        'file_change' {
            $step.changes = @($item.changes | ForEach-Object { @{ kind = $_.kind; path = $_.path } })
            if ($step.changes.Count) {
                ($step.changes | ForEach-Object { "$($_.kind) $($_.path)" }) -join "`n"
            } else { '文件变更' }
        }
        'web_search' { "搜索 $($item.query)".TrimEnd() }
        'mcp_tool_call' { "$($item.server) / $($item.tool)" }
        'todo_list' {
            $done = @($item.items | Where-Object completed).Count
            "待办 $done/$(@($item.items | Where-Object { $_ }).Count)"
        }
        'agent_message' { $item.text }
    }
    if (!$step.title) { return }
    $step.status = if ($item.status -eq 'failed' -or ($null -ne $item.exit_code -and $item.exit_code -ne 0)) { 'error' }
                   elseif ($Event.type -eq 'item.completed') { 'done' } else { 'running' }
    return $step
}
