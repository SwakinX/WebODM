# 成果导出：带带号 CGCS2000 投影

## 1. 功能概述

任务完成时自动把 GeoTIFF 成果重投影为 **CGCS2000 高斯克吕格（东坐标带带号）**，按 UI 上的项目/任务名称分层保存到指定目录；也可随时用命令补导已有成果。

- 只处理 `orthophoto.tif` / `dsm.tif` / `dtm.tif`
- 其它资产（LAZ、GLB、GPKG 等）不处理；某个 tif 不存在时静默跳过
- 默认 3 度带，带号按成果中心经度自动计算
- 输出 GeoTIFF 内嵌目标 CRS，不改动任何原始成果

## 2. 输出结构

```
<输出根>/
├── export_report.json          # 汇总：converted / missing / failed / uptodate
└── <项目名>/
    └── <任务名>/
        ├── orthophoto.tif
        ├── dsm.tif
        ├── dtm.tif
        └── metadata.json       # 源/目标 EPSG、带号、中心经度、源文件、状态
```

- 名称取 UI 显示的 `Project.name` / `Task.name`
- Windows 非法字符 `\/:*?"<>|` 替换为 `_`，超长截断，重名自动加 ID 后缀
- 目标文件比源新则跳过，`--force` 可强制重建

## 3. 带号与 EPSG 映射

| 分带 | 带号计算 | EPSG | false_easting |
| --- | --- | --- | --- |
| 3 度带（默认） | `Z = round(中心经度 / 3)` | `Z + 4488`（4513–4533） | `Z × 10⁶ + 500000` |
| 6 度带 | `Z = floor(中心经度 / 6) + 1` | `Z + 4478`（4491–4501） | `Z × 10⁶ + 500000` |

- 使用 zone 版定义，**东坐标含带号前缀**；CM 版（4502–4512 / 4534–4554）的 false_easting 只有 500000，不带带号，不要用
- 源 CRS 由 rasterio 从 GeoTIFF 读取，中心经度统一换算到 EPSG:4326 后计算
- CGCS2000 与 WGS84 在 PROJ 中默认按无基准偏移处理；如需严格七参数转换，需另行提供参数

实例：真实项目源为 EPSG:32648（UTM 48N），中心经度 `105.6407°E` → 3 度带 35 带 → `EPSG:4523`，东坐标 `35562208.76`。

## 4. 成果文件布局（重要）

WebODM 原生 ODM 成果**不在 `assets/` 根目录**，而在子目录（`Task.ASSETS_MAP`）：

| 规范输出名 | 根目录布局 | 原生 ODM 布局 |
| --- | --- | --- |
| `orthophoto.tif` | `assets/orthophoto.tif` | `assets/odm_orthophoto/odm_orthophoto.tif` |
| `dsm.tif` | `assets/dsm.tif` | `assets/odm_dem/dsm.tif` |
| `dtm.tif` | `assets/dtm.tif` | `assets/odm_dem/dtm.tif` |

脚本按顺序探测两种布局，命中后把实际路径记入 `metadata.json` 的 `source` 字段。

## 5. 配置项

`webodm/settings.py` 提供默认值，可在 `local_settings.py` 或环境变量中覆盖：

| 配置项 | 环境变量 | 默认值 |
| --- | --- | --- |
| `CGCS2000_EXPORT_ENABLED` | `WO_CGCS2000_EXPORT_ENABLED` | `YES` |
| `CGCS2000_EXPORT_DIR` | `WO_CGCS2000_EXPORT_DIR` | 便携包内 `cgcs2000_export/` |
| `CGCS2000_EXPORT_BAND` | `WO_CGCS2000_EXPORT_BAND` | `3` |
| `CGCS2000_EXPORT_ZONE` | `WO_CGCS2000_EXPORT_ZONE` | `auto` |
| `CGCS2000_EXPORT_RESAMPLE` | `WO_CGCS2000_EXPORT_RESAMPLE` | `bilinear` |
| `CGCS2000_EXPORT_FORCE` | `WO_CGCS2000_EXPORT_FORCE` | `NO` |
| `CGCS2000_GDALWARP` | `WO_CGCS2000_GDALWARP` | 自动探测 |

`CGCS2000_EXPORT_DIR` 为空则关闭自动导出。

## 6. 使用方式

### 自动触发

任务完成入口 `Task.extract_assets_and_complete()` 在发出 `task_completed` 信号后异步调用导出，失败只记日志、不影响任务状态。

### 手动补导（便携包）

```
scripts\export_cgcs2000.bat
scripts\export_cgcs2000.bat --out "D:\自定义目录"
scripts\export_cgcs2000.bat --task <任务ID> --force
```

bat 已封装 PROJ/GDAL 环境消毒，并调用管理命令：

```
python manage.py export_cgcs2000 [--out DIR] [--media DIR] [--band 3|6]
                                [--zone auto|N] [--resample METHOD]
                                [--force] [--project ID] [--task ID]
```

## 7. 踩坑记录

- **成果路径**：初版按 `assets/orthophoto.tif` 查找，真实成果全在 ODM 子目录，导致只导出 `metadata.json`、三项全是 `missing`。见第 4 节。
- **PROJ 环境变量**：机器装有 PostGIS/QGIS 时，机器级 `PROJ_LIB` / `GDAL_DATA` 可能指向旧版 `proj.db`，使 rasterio 报 `OGR Error code 6` 或把 CRS 误判为 `None`
  - 模块内 `ensure_proj_env()` 在便携包内强制使用包内 `rasterio/proj_data`
  - `gdalwarp_env()` 让 gdalwarp 子进程使用 `tools/osgeo/data/proj`
  - 自行用 Python 核对 CRS 时，务必先设置这两个环境变量
- **源码版本差异**：便携包 `webodm/` 是 WebODM 3.3.2 旧版，`E:\project\WebODM` 是较新的 fork；`task.py` / `settings.py` 差异较大，同步时只能把同样的改动分别适配到两边，不能整体覆盖
- **打包回滚**：`build_webodm_server_package.ps1` 会清空并重拷便携包，修复若只落在产物上会丢失；修复后的脚本已回写到仓库 `deploy/server_package/`，打包时会覆盖旧模板
- **服务缓存**：修改模块后，运行中的 waitress 进程仍用内存中的旧模块；自动导出要生效需 `stop.bat` → `start.bat` 重启，或直接用补导脚本（独立进程）

## 8. 验证记录（2026-11-11）

- 造 EPSG:4326 样本的回归测试 20 项全通过：EPSG:4526（38 带）、东坐标带号前缀、名称清洗与重名、缺失资产跳过、非 tif 忽略、幂等、6 度带 EPSG:4497、固定带号 4528、两种成果布局
- 任务完成 hook 异步产出 UI 名称层级，两个 tif 转换、dtm 缺失跳过
- 真实项目成果（UTM 48N，约 13–26 MB/文件）补导结果 `converted: 3`，输出 `EPSG:4523`、东坐标 `35562208.76`、北坐标约 `3236922`，WKT 含 `AUTHORITY["EPSG","4523"]`
- 测试产物在项目文件夹内 `_test_cgcs2000/`，已被 `.gitignore` 排除
