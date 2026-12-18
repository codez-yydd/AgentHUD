# Summarize a single capture. Use elapsed time for CPU weighting, not sample count.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Path)
$ErrorActionPreference = 'Stop'
$rows = @(Import-Csv -LiteralPath $Path)
if (!$rows.Count) { throw 'Empty capture.' }
$frames = @($rows | Group-Object Sample | Sort-Object { [int]$_.Name })
$previous = 0.0
$hostId = $null
$groups = @{}
for ($i = 0; $i -lt $frames.Count; $i++) {
    $frame = $frames[$i]
    $hosts = @($frame.Group | Where-Object Role -eq 'Host')
    if ($hosts.Count -ne 1 -or [int]$frame.Name -ne $i) { throw 'Expected one continuous AgentHUD capture.' }
    if ($i -eq 0) { $hostId = $hosts[0].ProcessId }
    $elapsed = [double]$hosts[0].ElapsedSec
    $dt = $elapsed - $previous
    if ($hostId -ne $hosts[0].ProcessId -or ($i -gt 0 -and $dt -le 0)) { throw 'Process or clock changed.' }
    $previous = $elapsed
    $totals = @{}
    foreach ($row in $frame.Group) {
        if ($row.Role -notin 'Host','Browser','Renderer','GPU','Utility' -or
            !$row.Handles -or !$row.ProcessId -or [double]$row.ElapsedSec -ne $elapsed) {
            throw 'Incomplete capture. Wait for the sampler to finish before reading the CSV.'
        }
        $keys = @($row.Role)
        if ($row.Role -ne 'Host') { $keys += 'WebView2' }
        foreach ($key in $keys) {
            if (!$totals[$key]) { $totals[$key] = @{ws=0.0;privateMiB=0.0;cpu=0.0;threads=0;handles=0} }
            $r = $totals[$key]
            $r.ws += [double]$row.WorkingSetMiB
            $r.privateMiB += [double]$row.PrivateMiB
            $r.cpu += [double]$row.CpuCorePct
            $r.threads += [int]$row.Threads
            $r.handles += [int]$row.Handles
        }
    }
    foreach ($key in $totals.Keys) {
        if (!$groups[$key]) { $groups[$key] = @{ws=0.0;privateMiB=0.0;peak=0.0;cpu=0.0;threads=0;handles=0} }
        $g = $groups[$key]
        $r = $totals[$key]
        $g.ws += $r.ws
        $g.privateMiB += $r.privateMiB
        $g.peak = [Math]::Max($g.peak, $r.privateMiB)
        if ($i) { $g.cpu += $r.cpu * $dt }
        $g.threads = [Math]::Max($g.threads, $r.threads)
        $g.handles = [Math]::Max($g.handles, $r.handles)
    }
}
$duration = $previous - [double]$rows[0].ElapsedSec
if ($duration -le 0) { throw 'Need at least two samples.' }
foreach ($key in 'Host','WebView2','Browser','Renderer','GPU','Utility') {
    $g = $groups[$key]
    if (!$g) { continue }
    [pscustomobject]@{
        Role = $key
        Seconds = [Math]::Round($duration, 1)
        CpuCorePct = [Math]::Round($g.cpu / $duration, 2)
        MeanWorkingSetMiB = [Math]::Round($g.ws / $frames.Count, 1)
        MeanPrivateMiB = [Math]::Round($g.privateMiB / $frames.Count, 1)
        PeakPrivateMiB = [Math]::Round($g.peak, 1)
        PeakThreads = $g.threads
        PeakHandles = $g.handles
    }
}
