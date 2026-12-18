# Windows only. Sample one AgentHUD instance and its WebView2 descendants.
# CPU is expressed as a percentage of one logical core. The first sample has no delta.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateRange(1,2147483647)][int]$RootId,
    [ValidateRange(2,86400)][int]$Samples = 61,
    [ValidateRange(100,60000)][int]$IntervalMs = 1000
)
$ErrorActionPreference = 'Stop'

function Get-AgentHudRole([string]$CommandLine) {
    if ($CommandLine -match '--type=([^\s"]+)') {
        switch ($Matches[1]) {
            'renderer' { return 'Renderer' }
            'gpu-process' { return 'GPU' }
            default { return 'Utility' }
        }
    }
    return 'Browser'
}

function Get-AgentHudTree($Root, $Children) {
    $queue = [Collections.Generic.Queue[object]]::new()
    $queue.Enqueue($Root)
    $visited = @{}
    while ($queue.Count) {
        $parent = $queue.Dequeue()
        $id = [int]$parent.ProcessId
        if ($visited.ContainsKey($id)) { continue }
        $visited[$id] = $true
        $parent
        foreach ($child in $Children[$id]) {
            if ($child.CreationDate -ge $parent.CreationDate) { $queue.Enqueue($child) }
        }
    }
}

function Measure-AgentHudTree {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    $previous = @{}
    $created = $null
    $last = 0.0
    for ($i = 0; $i -lt $Samples; $i++) {
        if ($i) { Start-Sleep -Milliseconds $IntervalMs }
        $tree = @{}
        $root = $null
        # Restrict the query and never export raw arguments or user profile paths.
        $rows = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$RootId OR Name='msedgewebview2.exe'" -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine,WorkingSetSize,PrivatePageCount,ThreadCount,HandleCount,KernelModeTime,UserModeTime
        foreach ($row in $rows) {
            if ($row.ProcessId -eq $RootId) { $root = $row; continue }
            $parentId = [int]$row.ParentProcessId
            $tree[$parentId] += @($row)
        }
        if (!$root -or $root.Name -notin @('AgentHUD.exe','zai-floating-monitor.exe','agenthud-residency.exe')) {
            throw 'Specified AgentHUD process is not running.'
        }
        if ($null -eq $created) { $created = $root.CreationDate }
        if ($created -ne $root.CreationDate) { throw 'Root PID was reused.' }
        $now = $clock.Elapsed.TotalSeconds
        $next = @{}
        $stamp = [DateTime]::UtcNow.ToString('o')
        foreach ($p in (Get-AgentHudTree $root $tree)) {
            $key = "$($p.ProcessId)/$($p.CreationDate.Ticks)"
            $next[$key] = [double]$p.KernelModeTime + [double]$p.UserModeTime
            $cpu = if ($previous.ContainsKey($key)) {
                [Math]::Round(($next[$key] - $previous[$key]) / 1e5 / ($now - $last), 3)
            }
            [pscustomobject]@{
                Sample = $i
                Utc = $stamp
                ElapsedSec = [Math]::Round($now, 3)
                ProcessId = $p.ProcessId
                Role = if ($p.ProcessId -eq $RootId) { 'Host' } else { Get-AgentHudRole $p.CommandLine }
                CpuCorePct = $cpu
                WorkingSetMiB = [Math]::Round($p.WorkingSetSize / 1MB, 3)
                PrivateMiB = [Math]::Round($p.PrivatePageCount / 1MB, 3)
                Threads = $p.ThreadCount
                Handles = $p.HandleCount
            }
        }
        $previous = $next
        $last = $now
    }
}
if ($MyInvocation.InvocationName -ne '.') { Measure-AgentHudTree }
