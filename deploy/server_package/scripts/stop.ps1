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
    foreach ($p in $procs) {
        # Get-Process 的 PID 属性是 Id（ProcessId 属于 CIM/Win32_Process）；
        # 写成 $p.ProcessId 会取到空值，taskkill 收到空的 /PID 并报
        # "Invalid syntax. Value expected for '/PID'"（2026-11-12 实测）。
        $procId = 0
        try { $procId = [int]$p.Id } catch {}
        if ($procId -le 0) {
            Write-Host ("[stop] 跳过 {0}：取不到 PID" -f $p.ProcessName) -ForegroundColor Yellow
            continue
        }
        Write-Host ("[stop] 终止 {0} PID={1}（含子进程树）..." -f $p.ProcessName, $procId)
        # 不再静默吞掉 taskkill 的错误，失败原因直接打到窗口，便于定位权限问题
        & taskkill /PID $procId /T /F 2>&1 | ForEach-Object { Write-Host "  $_" }
    }
    Start-Sleep -Seconds 1
    # 兜底：taskkill 失败（权限/句柄）时改用 Stop-Process，并校验是否真的清干净
    $left = Get-Process python, redis-server -ErrorAction SilentlyContinue | Where-Object {
        ($_.Path) -and
        ($_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase))
    }
    if ($left) {
        Write-Host "[stop] 仍有进程未退出，改用 Stop-Process 强制结束..." -ForegroundColor Yellow
        foreach ($p in $left) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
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
    # 这里临时降级 EAP，把输出全部吞掉，只按退出码给一行提示。
    $prevEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $pgCtl -D $dataDir stop -m fast 2>&1 | Out-Null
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
