# Offline regression checks. Never start or stop the user's desktop app.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/measure-windows-residency.ps1" -RootId 1
function New-FixtureProcess([int]$Id, [int]$Created) {
    [pscustomobject]@{ ProcessId=$Id; CreationDate=$Created }
}
$children = @{
    1 = @((New-FixtureProcess 2 20), (New-FixtureProcess 3 5))
    2 = @((New-FixtureProcess 4 30), (New-FixtureProcess 4 30))
    5 = @((New-FixtureProcess 6 40))
}
$tree = @(Get-AgentHudTree (New-FixtureProcess 1 10) $children)
if (($tree.ProcessId -join ',') -ne '1,2,4') { throw 'Unrelated, duplicated or stale child included.' }
foreach ($example in @{
    'msedgewebview2.exe'='Browser'
    '--type=renderer --lang=en-US'='Renderer'
    '--type=gpu-process'='GPU'
    '--type=utility'='Utility'
    '--type=crashpad-handler'='Utility'
}.GetEnumerator()) {
    if ((Get-AgentHudRole $example.Key) -ne $example.Value) { throw 'Incorrect role.' }
}

$file = [IO.Path]::GetTempFileName()
try {
    @'
Sample,ElapsedSec,ProcessId,Role,CpuCorePct,WorkingSetMiB,PrivateMiB,Threads,Handles
0,1,1,Host,,11,10,2,5
0,1,2,Browser,,10,5,4,4
0,1,3,Renderer,,20,10,5,5
1,2,1,Host,10,12,11,2,5
1,2,2,Browser,4,15,7,4,4
1,2,3,Renderer,8,23,12,5,5
2,5,1,Host,2,13,12,2,5
2,5,2,Browser,0,11,5,4,4
'@ | Set-Content -LiteralPath $file
    $report = & "$PSScriptRoot/summarize-windows-residency.ps1" -Path $file
    $web = $report | Where-Object Role -eq WebView2
    if ($web.PeakPrivateMiB -ne 19 -or $web.CpuCorePct -ne 3 -or $web.MeanPrivateMiB -ne 13 -or
        $web.PeakThreads -ne 9 -or $report[0].CpuCorePct -ne 4 -or $report[0].Seconds -ne 4) {
        throw 'Incorrect per-snapshot totals or CPU weighting.'
    }
    Add-Content -LiteralPath $file -Value '2,5,2,Host,0,0,0,0,0'
    $rejected = $false
    try { & "$PSScriptRoot/summarize-windows-residency.ps1" -Path $file } catch { $rejected = $true }
    if (!$rejected) { throw 'Mixed process captures accepted.' }
} finally {
    Remove-Item -LiteralPath $file
}
'Windows residency checks passed.'
