# ==========================================================================
#  WebODM 服务端便携包 - 启动脚本（前台编排，拉起 4 个后端进程后阻塞在健康检查）
#
#  进程编排（与官方 WebODM-Desktop 启动器 main.js 等价）：
#    1) PostgreSQL  : initdb（首次）+ pg_ctl start（仅绑定 127.0.0.1）
#    2) Redis       : redis-server（仅绑定 127.0.0.1 + requirepass）
#    3) WebODM      : manage.py migrate + syncgrids
#    4) 服务进程    : celery worker(-P eventlet) + celery beat + waitress-serve
#
#  关键点（沿用 NodeODX 包实测结论）：
#   - CONDA_SHLVL=0 防 conda AutoRun 注入噪声
#   - 不用 `*>` 重定向；Start-Process -RedirectStandardOutput/Error
#   - 环境消毒：目标机残留的 GDAL/PROJ 机器级变量统一改指包内
# ==========================================================================
[CmdletBinding()]
param(
    [string]$Config = ""
)

$ErrorActionPreference = "Stop"

try {
    & "$env:windir\System32\chcp.com" 65001 | Out-Null
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}

# ---- 定位 ----
$root = Split-Path -Parent $PSScriptRoot
$scripts = $PSScriptRoot
if (-not $Config) { $Config = Join-Path $scripts "webodm.config.json" }
if (-not (Test-Path -LiteralPath $Config)) { Write-Error "找不到运行配置 $Config，请先运行 deploy.ps1"; exit 1 }
$cfg = Get-Content -LiteralPath $Config -Raw | ConvertFrom-Json
$webPort  = [int]$cfg.webPort
$pgPort   = [int]$cfg.pgPort
$redisPort = [int]$cfg.redisPort
$redisPassword = [string]$cfg.redisPassword
$dbName   = [string]$cfg.dbName
if (-not $dbName) { $dbName = "webodm_dev" }

$webodmDir = Join-Path $root "webodm"
$pyDir     = Join-Path $root "python39"
$pgDir     = Join-Path $root "pgsql"
$redisDir  = Join-Path $root "redis"
$py        = Join-Path $pyDir "python.exe"
$logs      = Join-Path $root "logs"
New-Item -ItemType Directory -Force -Path $logs | Out-Null

Write-Host "[WebODM] 包根目录：$root"

# ---- 关键环境 ----
$env:PATH = "$pyDir;$pyDir\Scripts;$pgDir\bin;$root\tools\bin;$root\tools\osgeo;$redisDir;" + $env:PATH
$env:CONDA_SHLVL = "0"
Remove-Item Env:\PYTHONHOME -ErrorAction SilentlyContinue
# 环境消毒：目标机可能残留其他安装的机器级 GDAL/PROJ 变量（如 PostGIS 的 PROJ_LIB 指向旧版
# proj.db），统一覆盖为包内路径。PROJ 用 python39 rasterio 自带的新版 proj.db——实测可同时
# 满足 python39 全栈（rasterio/pyproj）与 ODX 系 CLI（gdal/pdal/entwine，PROJ 9.3 向前兼容）。
$env:PROJ_LIB  = Join-Path $pyDir "Lib\site-packages\rasterio\proj_data"
$env:PROJ_DATA = $env:PROJ_LIB
$env:GDAL_DATA = Join-Path $root "tools\osgeo\data\gdal"
$env:GDAL_DRIVER_PATH = Join-Path $root "tools\osgeo\gdalplugins"

# ---- 1. PostgreSQL ----
# PS5.1 坑：EAP=Stop 时原生程序往 stderr 写一行即被当终止性错误（2>&1 重定向同样触发），
# initdb/pg_isready/migrate 段统一临时降级 Continue，只认 $LASTEXITCODE。
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$dataDir = Join-Path $pgDir "data"
if (-not (Test-Path -LiteralPath (Join-Path $dataDir "PG_VERSION"))) {
    Write-Host "[WebODM] 首次运行：initdb 初始化数据目录..."
    $null = New-Item -ItemType Directory -Force -Path $dataDir
    & (Join-Path $pgDir "bin\initdb.exe") -D $dataDir -U postgres -A trust -E UTF8 2>&1 | ForEach-Object { Write-Host "  $_" }
    if ($LASTEXITCODE -ne 0) { $ErrorActionPreference = $prevEAP; Write-Error "initdb 失败"; exit 1 }
}
Write-Host "[WebODM] 启动 PostgreSQL（端口 $pgPort，仅 127.0.0.1）..."
# 幂等：pg_ctl status 返回 0 = 本数据目录的服务已在运行（重跑/上次中断后恢复）
& (Join-Path $pgDir "bin\pg_ctl.exe") -D $dataDir status 2>$null | Out-Null
$pgStatusOk = ($LASTEXITCODE -eq 0)
# 已在运行时也要核对端口：postmaster.pid 第 4 行是实际监听端口。
# 若与 config 的 pgPort 不一致（212 服务器历史残留 port=5433），脚本按 pgPort 探活/连接必然失败，
# 且会一直走"跳过启动"分支永远修不好。这里停掉本包实例并重新按正确端口拉起。
$runPortMismatch = $false
if ($pgStatusOk) {
    $pidFileNow = Join-Path $dataDir 'postmaster.pid'
    if (Test-Path -LiteralPath $pidFileNow) {
        $pl = @(Get-Content -LiteralPath $pidFileNow)
        if ($pl.Count -ge 4 -and $pl[3].Trim() -ne [string]$pgPort) {
            $runPortMismatch = $true
            $ownDir = ''
            if ($pl.Count -ge 2) { $ownDir = $pl[1].Trim().Replace('/', '\').TrimEnd('\') }
            $myDir = $dataDir.Replace('/', '\').TrimEnd('\')
            if (-not $ownDir.Equals($myDir, [System.StringComparison]::OrdinalIgnoreCase)) {
                $ErrorActionPreference = $prevEAP
                Write-Error "端口 $($pl[3].Trim()) 上的实例不属于本包数据目录，请人工确认后再操作。"
                exit 1
            }
            Write-Host "[WebODM] 运行中的 PostgreSQL 端口为 $($pl[3].Trim())，与配置的 $pgPort 不一致，正在停机修正..." -ForegroundColor Yellow
            & (Join-Path $pgDir 'bin\pg_ctl.exe') -D $dataDir stop -m fast 2>$null | Out-Null
            Start-Sleep -Seconds 2
        }
    }
}
if ($pgStatusOk -and -not $runPortMismatch) {
    Write-Host "[WebODM] PostgreSQL 已在运行，跳过启动。"
} else {
    # 端口写进 postgresql.conf（同名参数最后一次出现生效）。不使用 pg_ctl -o 传端口：
    # PS5.1 的 Start-Process -ArgumentList 不给含空格元素加引号，'-p N' 会被拆散导致 pg_ctl 报"无效操作模式"
    # 坑：历史部署可能在文件末尾留下 port = 5433 之类的行。旧逻辑只检查"文件里是否存在目标端口"，
    #     于是 5432 明明存在、末行 5433 却生效，PG 实际监听 5433，脚本仍按 config 的 5432 探活/连接
    #     （192.168.5.212 实测）。改为只认最后一个生效的 port 行，不一致就追加一行覆盖。
    $confFile = Join-Path $dataDir 'postgresql.conf'
    if (Test-Path -LiteralPath $confFile) {
        $expectedPort = 'port = ' + $pgPort
        $lastPort = @(Select-String -LiteralPath $confFile -Pattern '^\s*port\s*=') | Select-Object -Last 1
        if (-not $lastPort -or ($lastPort.Line.Trim() -ne $expectedPort)) {
            Add-Content -LiteralPath $confFile -Value $expectedPort
            Write-Host "[WebODM] 已把 postgresql.conf 的生效端口纠正为 $pgPort（覆盖历史端口行）。"
        }
    }
    # PG9.6 三坑：
    #  1) pg_ctl 默认 -w 等待模式配自定义端口时就绪探测永不返回；
    #  2) `pg_ctl start | Out-Null` 管道会被 postgres.exe 继承句柄且永不关闭 →
    #     PowerShell 永久阻塞（间歇性"启动卡死"的元凶）；
    #  3) Start-Process -Wait 会等 pg_ctl 拉起的 postgres（常驻服务）以及它继承的
    #     重定向文件句柄，同样永不返回 —— 2026-11-10「卡在 PG 启动」的直接原因。
    # 解决：-W 不等待 + 重定向到文件（无管道）+ 只短等 pg_ctl 自身退出。
    # 另：Windows 上 -W 的退出码并不等于 postmaster 状态（可能已拉起却返回非 0，
    #     也可能首次因端口/日志句柄的瞬时竞争失败），所以绝不据退出码直接判失败，
    #     统一以 pg_isready 探活为准；未就绪时自动重试一次，避免"必须启动两遍"。
    $pgStartOut = Join-Path $logs 'pg-start.out.log'
    function Start-Postgres([string]$outLog) {
        $p = Start-Process -FilePath (Join-Path $pgDir 'bin\pg_ctl.exe') `
            -ArgumentList @('-D', $dataDir, '-l', (Join-Path $logs 'pg.log'), '-W', 'start') `
            -WorkingDirectory $pgDir -RedirectStandardOutput $outLog -RedirectStandardError "$outLog.err" `
            -WindowStyle Hidden -PassThru
        # 带超时的 WaitForExit 只等 pg_ctl 进程本身，不等待被 postgres 继承的输出句柄
        $null = $p.WaitForExit(15000)
        $p.Refresh()
        if ($p.HasExited) { return $p.ExitCode }
        return 0
    }
    function Test-PgOwnPostmaster {
        $pf = Join-Path $dataDir 'postmaster.pid'
        if (-not (Test-Path -LiteralPath $pf)) { return $false }
        $lines = @(Get-Content -LiteralPath $pf)
        if ($lines.Count -lt 2) { return $false }
        $d = $lines[1].Trim().Replace('/', '\').TrimEnd('\')
        $m = $dataDir.Replace('/', '\').TrimEnd('\')
        return $d.Equals($m, [System.StringComparison]::OrdinalIgnoreCase)
    }
    $pgCtlCode = Start-Postgres $pgStartOut
    if ($pgCtlCode -ne 0) {
        Write-Host "[WebODM] pg_ctl 返回 $pgCtlCode，先探活并自动重试一次（不直接判失败）..." -ForegroundColor Yellow
        Start-Sleep -Seconds 2
        & (Join-Path $pgDir "bin\pg_isready.exe") -h 127.0.0.1 -p $pgPort | Out-Null
        if ($LASTEXITCODE -ne 0) {
            $null = Start-Postgres "$pgStartOut.retry"
            Start-Sleep -Seconds 2
        }
    }

    $deadline = (Get-Date).AddSeconds(60)
    $pgReady = $false
    while ((Get-Date) -lt $deadline) {
        & (Join-Path $pgDir "bin\pg_isready.exe") -h 127.0.0.1 -p $pgPort | Out-Null
        if ($LASTEXITCODE -eq 0) {
            # 端口有响应不代表是自己的库：若 postmaster.pid 指向别处，说明 5432 被其它实例占用
            # pid 文件可能刚落盘，给 2 秒再判一次，避免启动瞬间误报端口冲突
            if (-not (Test-PgOwnPostmaster)) { Start-Sleep -Seconds 2 }
            if (-not (Test-PgOwnPostmaster)) {
                $pf = Join-Path $dataDir 'postmaster.pid'
                if (Test-Path -LiteralPath $pf) {
                    Write-Host ("[WebODM] postmaster.pid 记录的数据目录：{0}" -f (@(Get-Content -LiteralPath $pf)[1])) -ForegroundColor Yellow
                } else {
                    Write-Host "[WebODM] 本包数据目录下没有 postmaster.pid，端口可能由其它 PostgreSQL 实例占用。" -ForegroundColor Yellow
                }
                $ErrorActionPreference = $prevEAP
                Write-Error "端口 $pgPort 已被其它 PostgreSQL 实例占用：请修改 scripts\webodm.config.json 的 pgPort 换端口，或先停止占用该端口的服务。若是从其它机器整包复制了 pgsql\data，请删除其中的 postmaster.pid / postmaster.opts。"
                exit 1
            }
            $pgReady = $true
            break
        }
        Start-Sleep -Seconds 2
    }
    if (-not $pgReady) {
        Write-Host "[WebODM] PostgreSQL 未就绪，诊断输出：" -ForegroundColor Red
        foreach ($f in @($pgStartOut, "$pgStartOut.err", "$pgStartOut.retry", "$pgStartOut.retry.err", (Join-Path $logs 'pg.log'))) {
            if (Test-Path -LiteralPath $f) {
                Write-Host ("--- {0} 尾部 ---" -f (Split-Path -Leaf $f))
                Get-Content -LiteralPath $f -Tail 10 | ForEach-Object { Write-Host "  $_" }
            }
        }
        $ErrorActionPreference = $prevEAP
        Write-Error "PostgreSQL 启动失败（已自动重试一次），诊断输出见上方，详见 logs\pg.log"
        exit 1
    }
}
Write-Host "[WebODM] PostgreSQL 就绪。"

# 建库 + PostGIS 扩展（幂等）
$psql = Join-Path $pgDir "bin\psql.exe"
$dbExists = & $psql -U postgres -h 127.0.0.1 -p $pgPort -tAc "SELECT 1 FROM pg_database WHERE datname='$dbName';" 2>$null
if ("$dbExists".Trim() -ne "1") {
    Write-Host "[WebODM] 创建数据库 $dbName ..."
    & (Join-Path $pgDir "bin\createdb.exe") -U postgres -h 127.0.0.1 -p $pgPort $dbName | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Error "createdb 失败"; exit 1 }
}
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& $psql -U postgres -h 127.0.0.1 -p $pgPort -d $dbName -q -c "CREATE EXTENSION IF NOT EXISTS postgis;" -c "CREATE EXTENSION IF NOT EXISTS postgis_topology;" -c "ALTER DATABASE $dbName SET postgis.gdal_enabled_drivers = 'ENABLE_ALL';" -c "ALTER DATABASE $dbName SET postgis.enable_outdb_rasters = true;" 2>$null
$ErrorActionPreference = $prevEAP
if ($LASTEXITCODE -ne 0) { Write-Error "PostGIS 扩展初始化失败（postgis 相关文件可能缺失）"; exit 1 }
Write-Host "[WebODM] 数据库 $dbName 就绪（PostGIS 已启用）。"

# ---- 2. Redis ----
if (-not $redisPassword) { Write-Error "redisPassword 为空，请先运行 deploy.ps1 生成配置"; exit 1 }
$redisConf = Join-Path $scripts "redis.generated.conf"
# TCP 探测（包内 redis 目录不带 redis-cli.exe）
function Test-TcpPort([int]$port) {
    try {
        $c = New-Object System.Net.Sockets.TcpClient('127.0.0.1', $port)
        $c.Close()
        return $true
    } catch { return $false }
}
# 直接用 TCP 发最小 HTTP 请求，绕开系统代理。
# 实测本机 Invoke-WebRequest 在端口无人监听时会被代理兜底返回 502，
# 原健康检查「有 HTTP 响应即视为已起」会把没起来的服务误判成就绪。
# 仅 2xx/3xx/4xx 算就绪；5xx（旧服务连不上库时的 500、代理 502）一律不算。
function Test-HttpOk([int]$port) {
    try {
        $client = New-Object System.Net.Sockets.TcpClient('127.0.0.1', $port)
        $stream = $client.GetStream()
        $stream.ReadTimeout = 5000
        $stream.WriteTimeout = 3000
        $req = [System.Text.Encoding]::ASCII.GetBytes("GET / HTTP/1.0`r`nHost: 127.0.0.1`r`nConnection: close`r`n`r`n")
        $stream.Write($req, 0, $req.Length)
        $buf = New-Object byte[] 256
        $n = $stream.Read($buf, 0, $buf.Length)
        $client.Close()
        if ($n -le 0) { return $false }
        $head = [System.Text.Encoding]::ASCII.GetString($buf, 0, $n)
        return [bool]($head -match '^HTTP/1\.[01]\s+(2\d\d|3\d\d|4\d\d)')
    } catch { return $false }
}
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
if (Test-TcpPort $redisPort) {
    Write-Host "[WebODM] Redis 已在运行，跳过启动。"
} else {
    Write-Host "[WebODM] 启动 Redis（端口 $redisPort，仅 127.0.0.1）..."
    $redisOut = Join-Path $logs "redis.out.log"
    $redisErr = Join-Path $logs "redis.err.log"
    $rp = Start-Process -FilePath (Join-Path $redisDir "redis-server.exe") -ArgumentList "`"$redisConf`"" -WorkingDirectory $redisDir -RedirectStandardOutput $redisOut -RedirectStandardError $redisErr -PassThru -WindowStyle Hidden
    $rp.Id | Set-Content -LiteralPath (Join-Path $scripts "redis.pid")

    $deadline = (Get-Date).AddSeconds(30)
    $redisUp = $false
    while ((Get-Date) -lt $deadline) {
        if (Test-TcpPort $redisPort) { $redisUp = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $redisUp) { $ErrorActionPreference = $prevEAP; Write-Error "Redis 30 秒内未就绪，详见 logs\redis.err.log（可能端口被占用）"; exit 1 }
}
$ErrorActionPreference = $prevEAP
Write-Host "[WebODM] Redis 就绪。"

# ---- 3. WebODM migrate ----
$env:WO_HEADLESS = "1"
Set-Location -LiteralPath $webodmDir
Write-Host "[WebODM] 数据库迁移（migrate，首次较慢）..."
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
$migLog = Join-Path $logs "migrate.log"
& $py manage.py migrate 2>&1 | Tee-Object -FilePath $migLog | Select-Object -Last 3
$migCode = $LASTEXITCODE
$ErrorActionPreference = $prevEAP
if ($migCode -ne 0) { Write-Error "migrate 失败，详见 logs\migrate.log"; exit 1 }
$prevEAP = $ErrorActionPreference
$ErrorActionPreference = "Continue"
& $py manage.py syncgrids 2>$null | Out-Null   # 尽力而为
$ErrorActionPreference = $prevEAP
Write-Host "[WebODM] migrate 完成。"

# ---- 4. 服务进程（celery worker / beat / waitress）----
function Start-Service([string]$name, [string]$exe, [string]$argStr, [string]$workDir) {
    $outLog = Join-Path $logs "$name.out.log"
    $errLog = Join-Path $logs "$name.err.log"
    $p = Start-Process -FilePath $exe -ArgumentList $argStr -WorkingDirectory $workDir -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru -WindowStyle Hidden
    $p.Id | Set-Content -LiteralPath (Join-Path $scripts "$name.pid")
    Start-Sleep -Seconds 2
    if ($p.HasExited) {
        Write-Host "[WebODM][警告] $name 启动即退出（ExitCode=$($p.ExitCode)），详见 logs\$name.err.log" -ForegroundColor Yellow
    } else {
        Write-Host ("[WebODM] {0} 已启动（PID={1}）" -f $name, $p.Id)
    }
    return $p
}

# 幂等守卫：已有同名服务进程（本包路径下）时跳过，防止重跑 start.ps1 造成双实例
# （Windows waitress 双绑 8001 时连接会随机分给两个进程，表现为"改了代码一半请求还是旧行为"）
function Test-PackageProc {
    # Get-CimInstance（WMI）在部分 Windows 上会无限挂起（SYSTEM 会话实测）→ 改用 Get-Process（不走 WMI）
    $procs = Get-Process python -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and ($_.Path -like ($py + '*'))
    }
    return [bool]$procs
}

# 按 pid 文件精确判断「某个服务」是否存活。
# 不能用笼统的 Test-PackageProc：celery 一启动，再判断 web 时就会误以为"已在运行"而跳过，
# 2026-11-10 实测表现为「celery 正常、web 始终没起来」。PID 可能被复用，须校验进程路径。
function Test-ServicePid([string]$name) {
    $pidFile = Join-Path $scripts "$name.pid"
    if (-not (Test-Path -LiteralPath $pidFile)) { return $false }
    $raw = Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue
    if (-not $raw) { return $false }
    $procId = 0
    if (-not [int]::TryParse($raw.Trim(), [ref]$procId)) { return $false }
    $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
    return ($null -ne $p -and $p.Path -and $p.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase))
}

# 残留旧进程守卫：8001 已被占用、确实有本包 python 进程，但 HTTP 不是 2xx/3xx/4xx，
# 说明是配置变更后未重启的旧服务（占着端口、连着旧数据库端口）。
# 若 8001 根本没监听（例如上次只起了 celery、web 漏启），不要清理，
# 保留健康进程，交给下面按 pid 文件的判断补启缺失的服务。
if ((Test-TcpPort $webPort) -and (Test-PackageProc) -and -not (Test-HttpOk $webPort)) {
    # PS5.1 坑：EAP=Stop 时原生命令往 stderr 写一行会被当成终止性错误，临时降级
    $guardEAP = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    Write-Host "[WebODM] 检测到残留的旧服务进程（配置已变更但服务未重启），正在清理..." -ForegroundColor Yellow
    $stale = Get-Process python -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
    }
    foreach ($p in $stale) {
        Write-Host ("[WebODM] 终止残留进程 {0} PID={1}" -f $p.ProcessName, $p.Id)
        & taskkill /PID $($p.Id) /T /F 2>&1 | ForEach-Object { Write-Host "  $_" }
    }
    Start-Sleep -Seconds 2
    $stale = Get-Process python -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -and $_.Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
    }
    if ($stale) {
        $ErrorActionPreference = $guardEAP
        Write-Error "残留进程清理失败（可能权限不足），请以管理员身份运行 stop.bat 后重新运行 start.bat。"
        exit 1
    }
    Write-Host "[WebODM] 残留进程已清理，继续启动服务。"
    $ErrorActionPreference = $guardEAP
}

if ((Test-ServicePid "celery-worker") -and (Test-ServicePid "celery-beat")) {
    Write-Host "[WebODM] celery 已在运行，跳过 worker/beat 启动。"
} else {
    # 池选择：eventlet 实测稳定（此前"worker 冻结"实为 beat 因 pidfile 残留退出所致，见下）；
    # threads 池在 py3.9+celery4.4 会撞 timer2 isAlive 兼容 bug，不可用
    if (-not (Test-ServicePid "celery-worker")) { Start-Service "celery-worker" $py "-m celery -A worker worker -l info -P eventlet" $webodmDir | Out-Null }
    # --pidfile= 必须带：默认 pidfile(celerybeat.pid) 在 Windows 上会被死进程残留+PID回收卡死，
    # 导致 beat 启动即退出（"Pidfile already exists"）→ 没有 beat 就没有每 5 秒的分发/轮询循环
    if (-not (Test-ServicePid "celery-beat")) { Start-Service "celery-beat" $py "-m celery -A worker beat --pidfile=" $webodmDir | Out-Null }
}
# 用 python -m waitress 而非 Scripts\waitress-serve.exe（pip wrapper 在 Start-Process 重定向下启动即退且无输出）
if (Test-ServicePid "web") {
    Write-Host "[WebODM] web 已在运行，跳过启动（改代码后请先 stop.ps1 再 start.ps1）。"
} else {
    Start-Service "web" $py "-m waitress --listen=0.0.0.0:$webPort --threads=8 webodm.wsgi:application" $webodmDir | Out-Null
}

# ---- 5. 健康检查 ----
Write-Host "[WebODM] 健康检查 http://127.0.0.1:$webPort ..."
$deadline = (Get-Date).AddSeconds(180)
$up = $false
while ((Get-Date) -lt $deadline) {
    if (Test-HttpOk $webPort) { $up = $true; break }
    Start-Sleep -Seconds 3
}
if (-not $up) {
    Write-Host "[WebODM][错误] 180 秒内 Web 服务未就绪。诊断信息：" -ForegroundColor Red
    Write-Host ("[WebODM] 8001 端口监听：{0}；web.pid 存在：{1}" -f (Test-TcpPort $webPort), (Test-Path -LiteralPath (Join-Path $scripts 'web.pid')))
    foreach ($l in @("web.err.log", "web.out.log", "celery-worker.err.log")) {
        $p = Join-Path $logs $l
        if (Test-Path -LiteralPath $p) { Write-Host "--- $l 尾部 ---"; Get-Content -LiteralPath $p -Tail 15 }
    }
    exit 1
}
Write-Host ""
Write-Host ("[WebODM] 全部就绪：http://<本机IP>:{0}   （浏览器访问；首次注册的第一个账号即管理员）" -f $webPort) -ForegroundColor Green
Write-Host "[WebODM] 日志目录：$logs   停止：stop.bat" -ForegroundColor Green
