# ==========================================================================
#  WebODM 服务端便携包 - 停服脚本
#
#  只杀本包目录下的进程（按 ExecutablePath 前缀匹配），不会误伤同机其他
#  Python/Redis/PostgreSQL 实例（例如官方桌面版的 WebODM）。
#
#  用法：  .\stop.ps1
#           .\stop.ps1 -RemoveTask   （同时删除自启计划任务与防火墙规则）
# ==========================================================================
[CmdletBinding()]
param(
    [string]$Config = "",
    [switch]$RemoveTask
)

$ErrorActionPreference = "Stop"

try {
    & "$env:windir\System32\chcp.com" 65001 | Out-Null
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

$root = Split-Path -Parent $PSScriptRoot
$scripts = $PSScriptRoot
if (-not $Config) { $Config = Join-Path $scripts "webodm.config.json" }
$webPort = 8000
if (Test-Path -LiteralPath $Config) {
    try {
        $cfg = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
        if ($cfg.webPort) { $webPort = [int]$cfg.webPort }
    } catch {}
}

$pgDir = Join-Path $root "pgsql"

# ---- 1. 扫杀本包目录下的 python / celery / waitress / redis 进程（含子进程树）----
# Get-Process .Path 不走 WMI（Get-CimInstance Win32_Process 在部分 Windows 上会无限挂起）
# 注意：Name / ProcessName 不带 .exe，写成 "python.exe" 会一个都匹配不到，
#       旧服务进程就永远清不掉（2026-11-10 残留 5433 旧进程的直接原因）。
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$procs = Get-Process python, redis-server, postgres -ErrorAction SilentlyContinue |
    Where-Object {
        ($_.Path) -and
        ($_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)) -and
        ($_.ProcessName -in @("python", "redis-server"))
    }
if ($procs) {
    # 只在这里访问一次 .Path 判断归属；后续全部按已知 PID 操作。
    # 不对「正在退出 / 无权限 / 子进程」反复查询可执行文件路径，
    # 避免 Get-Process.Path 在这类进程上阻塞（212 上停服卡住的嫌疑点）。
    $ids = @()
    foreach ($p in $procs) {
        # Get-Process 的 PID 属性是 Id（ProcessId 属于 CIM/Win32_Process）。
        # 这里不再调 taskkill：PS5.1 下原生命令输出走「2>&1 | 管道」时，
        # 被 /T 杀掉的子进程可能仍持有管道写句柄，PowerShell 会一直等句柄关闭，
        # 表现为打印 SUCCESS 后脚本卡死（2026-11-12 实测）。Stop-Process 是
        # PowerShell 原生操作，不产生管道、不继承句柄，也不会触发 NativeCommandError。
        $procId = 0
        try { $procId = [int]$p.Id } catch {}
        if ($procId -le 0) {
            Write-Host ("[stop] 跳过 {0}：取不到 PID" -f $p.ProcessName) -ForegroundColor Yellow
            continue
        }
        $ids += $procId
        Write-Host ("[stop] 终止 {0} PID={1}..." -f $p.ProcessName, $procId)
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }
    # 多轮兜底：只按已知 PID 查存活，不再重新枚举进程 / 访问 .Path
    Start-Sleep -Milliseconds 500
    for ($round = 1; $round -le 3; $round++) {
        $left = @(Get-Process -Id $ids -ErrorAction SilentlyContinue)
        if ($left.Count -eq 0) { break }
        Write-Host ("[stop] 第 {0} 轮清理：仍有 {1} 个进程..." -f $round, $left.Count) -ForegroundColor Yellow
        foreach ($p in $left) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
        Start-Sleep -Milliseconds 500
    }
} else {
    Write-Host "[stop] 本包无运行中的 WebODM/Redis 进程。"
}
$ErrorActionPreference = $prevEAP

# ---- 2. PostgreSQL（pg_ctl 干净停机）----
$pgCtl = Join-Path $pgDir "bin\pg_ctl.exe"
$dataDir = Join-Path $pgDir "data"
if ((Test-Path -LiteralPath $pgCtl) -and (Test-Path -LiteralPath (Join-Path $dataDir "PG_VERSION"))) {
    Write-Host "[stop] 停止 PostgreSQL..."
    # PS5.1 坑：EAP=Stop 时原生命令往 stderr 写一行即被当作 NativeCommandError 抛出，
    # 2>$null / Out-Null 都挡不住。PG 已停时 pg_ctl 会报
    # "could not send stop signal (PID: x): No such process"，属于正常收尾，不该中断停服。
    # 这里临时降级 EAP，把输出全部吞掉（同样不用管道，避免继承句柄导致等待），
    # 只按退出码给一行提示。
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $null = & $pgCtl -D $dataDir stop -m fast 2>&1
        if ($LASTEXITCODE -ne 0) {
            Write-Host ("[stop] PostgreSQL 未在运行或已停止（已忽略 pg_ctl 退出码 {0}）。" -f $LASTEXITCODE) -ForegroundColor Yellow
        }
    } catch {
        Write-Host ("[stop] PostgreSQL 停止检查异常（已忽略）：{0}" -f $_.Exception.Message) -ForegroundColor Yellow
    } finally {
        $ErrorActionPreference = $prevEAP
    }
}

# ---- 3. 清理 PID 文件 ----
foreach ($f in @("celery-worker.pid", "celery-beat.pid", "web.pid", "redis.pid")) {
    Remove-Item -LiteralPath (Join-Path $scripts $f) -ErrorAction SilentlyContinue | Out-Null
}

if ($RemoveTask) {
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    & schtasks /Delete /TN "WebODM-Server" /F 2>$null | Out-Null
    & netsh advfirewall firewall delete rule name="WebODM-Server-$webPort" >$null 2>$null
    $ErrorActionPreference = $prevEAP
    Write-Host "[stop] 已删除计划任务 WebODM-Server 与防火墙规则（如存在）。"
}

Start-Sleep -Seconds 1
Write-Host "[stop] 已全部停止。"
