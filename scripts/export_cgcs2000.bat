@echo off
chcp 65001 >nul
setlocal
rem One-shot CGCS2000 export / backfill for the WebODM portable package.
rem Usage: scripts\export_cgcs2000.bat [--out D:\output] [--task <id>] [--force]
set "PKG=%~dp0.."
set "PY=%PKG%\python39\python.exe"
set "PROJ_LIB=%PKG%\python39\Lib\site-packages\rasterio\proj_data"
set "PROJ_DATA=%PROJ_LIB%"
set "GDAL_DATA=%PKG%\tools\osgeo\data\gdal"
set "GDAL_DRIVER_PATH=%PKG%\tools\osgeo\gdalplugins"
set "PATH=%PKG%\python39;%PKG%\python39\Scripts;%PKG%\pgsql\bin;%PKG%\tools\bin;%PKG%\tools\osgeo;%PKG%\redis;%PATH%"
set "CONDA_SHLVL=0"
set "WO_HEADLESS=1"
pushd "%PKG%\webodm"
"%PY%" manage.py export_cgcs2000 %*
set "RC=%ERRORLEVEL%"
popd
endlocal & exit /b %RC%
