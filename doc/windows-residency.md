# Windows 常驻资源采样

在项目根目录用 PowerShell 7 运行。先从任务管理器确认目标 AgentHUD 的 PID，每个场景单独采样，保持相同的构建、数据和窗口组合。

```powershell
Get-Process -Name AgentHUD,zai-floating-monitor -ErrorAction SilentlyContinue | Select-Object Id,Path
$rootId = Read-Host '目标 PID'
$file = Join-Path $env:TEMP ("agenthud-" + [guid]::NewGuid() + ".csv")
./scripts/measure-windows-residency.ps1 -RootId $rootId -Samples 61 -IntervalMs 1000 | Export-Csv -LiteralPath $file
./scripts/summarize-windows-residency.ps1 -Path $file | Format-Table
./scripts/test-windows-residency.ps1
```

采样脚本只读指定实例和它的 WebView2 子进程，不启停窗口。通过进程父子关系和创建时间过滤其他实例，命令行只用于识别角色，不写入 CSV。根进程退出或 PID 被复用时采样中止。

建议分别记录预热、首次展示、最小化、隐藏、反复开关后、关闭主窗口后的数据。验证面板空闲释放时保持隐藏超过 5 分钟，并确认 WebView 收到了隐藏事件。比较不同运行时应同时记录版本和窗口数量。

- Host 为原生进程，WebView2 为浏览器、渲染器、GPU 和辅助进程合计。后四项是分项，不能再次累加。
- PrivateMiB 为进程私有提交量。工作集可能重复计算共享页，不能直接作为系统物理内存增量。均值按快照计算，峰值取同一时刻的角色合计。
- CpuCorePct 以一个逻辑核心为 100%，按实际时间加权。每个进程第一条样本缺少差值，短命进程和进程退出前最后一段 CPU 可能漏计。采样间隔另加 CIM 查询耗时，以 Seconds 为准。
- 进程采样无法识别某个定时器或证明内存泄漏。定位隐藏行为时同时核对原生窗口状态与页面的 document.hidden。
