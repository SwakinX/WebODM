# 成果导出：CGCS2000 3 度带投影（默认不带带号）

## 1. 功能概述

任务完成时自动把 GeoTIFF 成果重投影为 **CGCS2000 高斯克吕格 3 度带**，按 UI 上的项目/任务名称分层保存到指定目录；也可随时用命令补导已有成果。

**东坐标口径（2026-12-08 起）**：默认 `easting=cm`，即**不带带号**的中央经线版（东坐标以 500000 为基数）；需要带号前缀时用 `easting=zone`。两者可通过配置或命令行切换。

- 只处理 `orthophoto.tif` / `dsm.tif` / `dtm.tif`，其中 orthophoto 转换后顺带建金字塔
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

| 分带 | 东坐标口径 | 带号计算 | EPSG | false_easting |
| --- | --- | --- | --- | --- |
| 3 度带（默认） | **cm（不带带号，默认）** | `Z = round(中心经度 / 3)` | `Z + 4509`（4534–4554） | `500000` |
| 3 度带 | zone（带号前缀） | 同上 | `Z + 4488`（4513–4533） | `Z × 10⁶ + 500000` |
| 6 度带 | cm | `Z = floor(中心经度 / 6) + 1` | `Z + 4489`（4502–4512） | `500000` |
| 6 度带 | zone | 同上 | `Z + 4478`（4491–4501） | `Z × 10⁶ + 500000` |

- 默认使用 CM 版定义（**东坐标不带带号**）；`easting=zone` 时改回 zone 版（东坐标含带号前缀）。两版几何一致，只是东坐标差 `带号×10⁶`
- 源 CRS 由 rasterio 从 GeoTIFF 读取，中心经度统一换算到 EPSG:4326 后计算
- CGCS2000 与 WGS84 在 PROJ 中默认按无基准偏移处理；如需严格七参数转换，需另行提供参数

实例：真实项目源为 EPSG:32648（UTM 48N），中心经度 `105.6407°E` → 3 度带 35 带：

- `easting=cm`（默认）→ `EPSG:4544`，东坐标 `562208.76`（≈ 原带号版 - 35000000）
- `easting=zone` → `EPSG:4523`，东坐标 `35562208.76`

2026-12-08 实测（中浅215，中心经度 105.8214°E）：`EPSG:4544`、`E=577465.85`、`N=3469029.82`。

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
| `CGCS2000_EXPORT_EASTING` | `WO_CGCS2000_EXPORT_EASTING` | `cm`（不带带号）/ `zone` |
| `CGCS2000_EXPORT_RESAMPLE` | `WO_CGCS2000_EXPORT_RESAMPLE` | `bilinear` |
| `CGCS2000_EXPORT_FORCE` | `WO_CGCS2000_EXPORT_FORCE` | `NO` |
| `CGCS2000_GDALWARP` | `WO_CGCS2000_GDALWARP` | 自动探测 |

`CGCS2000_EXPORT_DIR` 为空则关闭自动导出。

### 输出路径放在配置文件里（推荐）

**不要把导出路径写进 `local_settings.py`** —— 这个文件在打包和换服务器时会被模板覆盖，
路径会悄悄丢回包内默认目录。

正确做法是写 `<pkg>/data/cgcs2000.config.json`：

```json
{
  "export_dir": "D:/1.高清影像备份/航飞影像",
  "band": 3,
  "zone": "auto",
  "easting": "cm",
  "resample": "bilinear"
}
```

`webodm/settings.py` 在环境变量为空时会读这个文件。优先级：
环境变量 > `data/cgcs2000.config.json` > 内置默认（band=3 / zone=auto / easting=cm）。
`data/` 目录不参与代码替换，换机器、覆盖 `webodm/` 都不受影响。改完需重启 WebODM。

### 垂直金字塔（DOM）

导出 `orthophoto.tif` 时会自动调用 `gdaladdo` 建**内部金字塔**（2/4/8/16/32 五级，
average 算法，DEFLATE 压缩，块大小 256）：

- 只对 DOM 建，DSM/DTM 是等值面数据，建了纯属浪费空间
- 只有状态为 `converted`（新转出来的）才建；`uptodate` 跳过的不会重复处理
- 结果记在 `metadata.json` 的 `assets[].pyramid`：`{"status": "built", "levels": [...]}`
- 找不到 `gdaladdo` 时记 `"status": "skipped"`，**不影响导出本身**
- 建金字塔会让单张 DOM 多花几十秒到几分钟，但 QGIS 打开几 GB 的正射不用再逐像素重算

没有金字塔的大图，在 QGIS 里缩放会卡到无法操作；有了 .ovr 内嵌概览，任何缩放级别都是秒开。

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
                                [--zone auto|N] [--easting cm|zone]
                                [--resample METHOD]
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

## 9. 2026-12-08 口径更正（带号 → 不带带号）

- 客户实际用图要求**不带带号**的 3 度带投影，原实现用的是带号前缀版（4523），东坐标多了 `35000000`。
- 修改：`epsg_for_zone()` 增加 `easting` 参数，默认 `cm`；settings 增加 `CGCS2000_EXPORT_EASTING`；
  配置文件支持 `easting`；管理命令增加 `--easting`；`metadata.json` / `export_report.json` 记录 `easting_mode`。
- 重导：`manage.py export_cgcs2000 --force --easting cm` 覆盖全部历史成果（先删旧 `.ovr`/`.aux.xml`）。
- 导出对话框（单任务下载）新增两个自动选项：`cgcs2000-3deg-cm` / `cgcs2000-3deg-zone`，
  由后端 `auto_epsg_for_raster()` 按影像中心经线解析。
