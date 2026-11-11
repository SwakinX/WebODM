# ==========================================================================
#  WebODM 服务端便携包 - 打包脚本（在打包机上运行）
#
#  组件来源：
#    webodm\   <- E:\project\WebODM（fork 源码，需先完成 npm install + webpack 构建）
#    python39\ <- E:\WebODM\resources\app\apps\python39（官方 Desktop 版携带，依赖已装全）
#    pgsql\    <- 同上（PostgreSQL 9.6.17 + PostGIS 2.5.3 便携版）
#    redis\    <- 同上（redis-server.exe）
#    tools\    <- ODX 便携包（SuperBuild bin: pdal/entwine/exiftool；venv osgeo: GDAL CLI；proj 数据）
#    redist\   <- ODX 便携包 vc_redist
#
#  用法：powershell -ExecutionPolicy Bypass -File scripts\build_webodm_server_package.ps1
#        （脚本已纳入本仓库；从其它工作树打包时用 -WebodmSrc 指向该工作树，
#          其余组件路径可用 -Apps / -OdxRoot / -SrcPkg / -OutDir 覆盖。）
# ==========================================================================
[CmdletBinding()]
param(
    [string]$OutDir    = "E:\project\_dist\WebODM-3.3.2-server-portable-win64",
    [string]$WebodmSrc = "E:\project\WebODM",
    [string]$Apps      = "E:\WebODM\resources\app\apps",
    [string]$OdxRoot   = "E:\project\_dist\NodeODX-2.4.0-ODX-3.8.5-portable-win64",
    [string]$SrcPkg    = "E:\project\_tools\webodm_server_package",
    [switch]$SkipFrontendCheck
)

$ErrorActionPreference = "Stop"

function Write-Step([string]$m) { Write-Host ("[build] " + $m) -ForegroundColor Cyan }

# ---- 0. 前置检查 ----
foreach ($f in @(
    (Join-Path $WebodmSrc 'manage.py'),
    (Join-Path $WebodmSrc 'webpack-stats.json'),
    (Join-Path $Apps 'python39\python.exe'),
    (Join-Path $Apps 'pgsql\bin\pg_ctl.exe'),
    (Join-Path $Apps 'redis\redis-server.exe'),
    (Join-Path $OdxRoot 'odx\SuperBuild\install\bin\pdal.exe'),
    (Join-Path $OdxRoot 'odx\SuperBuild\install\bin\entwine.exe'),
    (Join-Path $OdxRoot 'odx\venv\Lib\site-packages\osgeo\gdalwarp.exe'),
    (Join-Path $SrcPkg 'local_settings.py'))) {
    if (-not (Test-Path -LiteralPath $f)) { Write-Host "[build][错误] 组件缺失：$f" -ForegroundColor Red; exit 1 }
}
if (-not $SkipFrontendCheck) {
    $bundles = Join-Path $WebodmSrc 'app\static\app\bundles'
    if (-not (Test-Path -LiteralPath $bundles) -or -not (Get-ChildItem -LiteralPath $bundles -Filter '*.js' -ErrorAction SilentlyContinue)) {
        Write-Host "[build][错误] 前端未构建：$bundles 为空。先在 $WebodmSrc 运行 npm install && npx webpack --mode production" -ForegroundColor Red
        exit 1
    }
}
Write-Step "前置检查通过"

# ---- 1. 清空目标 ----
if (Test-Path -LiteralPath $OutDir) {
    Write-Step "清空旧包：$OutDir"
    Remove-Item -LiteralPath $OutDir -Recurse -Force
}
$null = New-Item -ItemType Directory -Force -Path $OutDir

# ---- 2. robocopy 封装（退出码 0-7 均视为成功）----
function Copy-Tree([string]$src, [string]$dst, [string[]]$xd = @(), [string[]]$xf = @()) {
    $args = @($src, $dst, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP')
    foreach ($d in $xd) { $args += "/XD"; $args += $d }
    foreach ($f in $xf) { $args += "/XF"; $args += $f }
    & robocopy @args | Out-Null
    if ($LASTEXITCODE -gt 7) { Write-Host "[build][错误] robocopy 失败（$src -> $dst，退出码 $LASTEXITCODE）" -ForegroundColor Red; exit 1 }
}

Write-Step "webodm\  <- fork 源码（排除 .git/node_modules/__pycache__/local_settings）"
Copy-Tree $WebodmSrc (Join-Path $OutDir 'webodm') @('.git', 'node_modules', '__pycache__', 'deploy') @('celerybeat-schedule*', '*.pyc', 'local_settings.py', '*.log')

Write-Step "复制 local_settings.py（便携运行时配置模板）"
Copy-Item -LiteralPath (Join-Path $SrcPkg 'local_settings.py') -Destination (Join-Path $OutDir 'webodm\webodm\local_settings.py') -Force

Write-Step "python39\ <- Desktop 版（依赖已装全）"
Copy-Tree (Join-Path $Apps 'python39') (Join-Path $OutDir 'python39')

Write-Step "pgsql\ <- Desktop 版（PostgreSQL 9.6.17 + PostGIS 2.5.3）"
Copy-Tree (Join-Path $Apps 'pgsql') (Join-Path $OutDir 'pgsql') @() @('start.bat')

Write-Step "redis\ <- Desktop 版"
Copy-Tree (Join-Path $Apps 'redis') (Join-Path $OutDir 'redis') @() @('dump.rdb', 'redis.pass.conf')

Write-Step "tools\bin <- ODX SuperBuild（pdal/entwine/exiftool 及依赖 DLL）"
Copy-Tree (Join-Path $OdxRoot 'odx\SuperBuild\install\bin') (Join-Path $OutDir 'tools\bin')

Write-Step "tools\osgeo <- ODX venv（GDAL CLI 全套 + 数据）"
Copy-Tree (Join-Path $OdxRoot 'odx\venv\Lib\site-packages\osgeo') (Join-Path $OutDir 'tools\osgeo')

Write-Step "tools\proj <- PROJ 数据"
Copy-Tree (Join-Path $OdxRoot 'odx\venv\Lib\site-packages\rasterio\proj_data') (Join-Path $OutDir 'tools\proj')

Write-Step "redist\ <- VC++ 运行库"
$null = New-Item -ItemType Directory -Force -Path (Join-Path $OutDir 'redist')
Copy-Item -LiteralPath (Join-Path $OdxRoot 'redist\vc_redist.x64.exe') -Destination (Join-Path $OutDir 'redist\vc_redist.x64.exe') -Force

Write-Step "scripts\ + bat + README"
$null = New-Item -ItemType Directory -Force -Path (Join-Path $OutDir 'scripts')
Copy-Item -LiteralPath (Join-Path $SrcPkg 'scripts\deploy.ps1'), (Join-Path $SrcPkg 'scripts\start.ps1'), (Join-Path $SrcPkg 'scripts\stop.ps1') -Destination (Join-Path $OutDir 'scripts') -Force
$cgcsBat = Join-Path $WebodmSrc 'scripts\export_cgcs2000.bat'
if (Test-Path -LiteralPath $cgcsBat) {
    Write-Step "复制 CGCS2000 补导脚本（来自 fork 源码 scripts\）"
    Copy-Item -LiteralPath $cgcsBat -Destination (Join-Path $OutDir 'scripts') -Force
}
Copy-Item -LiteralPath (Join-Path $SrcPkg 'deploy.bat'), (Join-Path $SrcPkg 'start.bat'), (Join-Path $SrcPkg 'stop.bat') -Destination $OutDir -Force
Copy-Item -LiteralPath (Join-Path $SrcPkg 'README.md') -Destination $OutDir -Force

# 旧模板（_tools\webodm_server_package）里可能还是未修复的版本，
# 用仓库内 deploy\server_package 的修复版覆盖，保证重新打包不丢修复。
Write-Step "应用仓库内修复版部署脚本（deploy\server_package）"
$fixRoot = Join-Path $WebodmSrc 'deploy\server_package'
if (Test-Path -LiteralPath $fixRoot) {
    foreach ($pair in @(
        @('scripts\start.ps1', 'scripts\start.ps1'),
        @('scripts\stop.ps1',  'scripts\stop.ps1'),
        @('local_settings.py', 'webodm\webodm\local_settings.py')
    )) {
        $fixSrc = Join-Path $fixRoot $pair[0]
        if (Test-Path -LiteralPath $fixSrc) {
            Copy-Item -LiteralPath $fixSrc -Destination (Join-Path $OutDir $pair[1]) -Force
        }
    }
}

# ---- 3. 编码规范（ps1/bat/md -> UTF8 BOM + CRLF；bat 需 ASCII）----
Write-Step "编码规范化"
$py = Join-Path $Apps 'python39\python.exe'
& $py -c "import sys; sys.path.insert(0, r'E:\project\_tools'); import fix_encoding" 2>$null | Out-Null
# fix_encoding.py 的 PKG 指向 NodeODX 包，这里直接内联处理本包
$code = @'
import sys
from pathlib import Path
PKG = Path(sys.argv[1])
def norm(p, bom):
    raw = p.read_bytes()
    if raw.startswith(b"\xef\xbb\xbf"): raw = raw[3:]
    t = raw.decode("utf-8").replace("\r\n", "\n").replace("\r", "\n").replace("\n", "\r\n")
    data = t.encode("utf-8")
    if bom: data = b"\xef\xbb\xbf" + data
    p.write_bytes(data)
for pattern, bom in (("scripts/*.ps1", True), ("*.bat", False), ("README.md", True)):
    for f in PKG.glob(pattern):
        if pattern == "*.bat":
            try: f.read_bytes().decode("ascii")
            except UnicodeEncodeError as e: print(f"[FAIL] {f.name}: {e}"); sys.exit(1)
        norm(f, bom)
        print(f"[OK] {f.name}")
'@
$codeFile = Join-Path $env:TEMP "normalize_pkg_encoding.py"
[System.IO.File]::WriteAllText($codeFile, $code, (New-Object System.Text.UTF8Encoding($false)))
& $py -I $codeFile $OutDir
Remove-Item -LiteralPath $codeFile -Force

# ---- 4. 体积汇总 ----
$size = (Get-ChildItem -LiteralPath $OutDir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum
Write-Step ("打包完成：{0}（共 {1:N1} GB）" -f $OutDir, ($size / 1GB))
