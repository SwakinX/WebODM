# WebODM 便携包部署排障手册

本文汇总 2026-11-10 在本机便携包与 192.168.5.212 服务器上定位到的全部问题点，供后续部署、打包与升级时对照。

## 1. 环境拓扑

- 本机开发/修复：`E:\project\_dist\WebODM-3.3.2-server-portable-win64`
  - webPort 8001 / redisPort 6380 / pgPort 5432
- 服务器 192.168.5.212：`D:\servers\WebODM-3.3.2-server-portable-win64`（Windows Server 2022）
  - webPort 8000 / redisPort 6379 / pgPort 5432
- SSH：`ssh 192.168.5.212`，默认 shell 为 cmd.exe
  - 中文日志需转码：`ssh ... type <file> | iconv -f GBK -t UTF-8`
- 源码仓库：`E:\project\WebODM`；打包模板：`E:\project\_tools\webodm_server_package`

## 2. 配置约定

- `scripts/webodm.config.json` 是端口与数据库名的唯一来源
- `webodm/webodm/local_settings.py` 读取 pgPort / redisPort / redisPassword
- 运行中的进程不会重读配置，改配置必须 `stop.bat` → `start.bat`
- PG 端口写进 `pgsql/data/postgresql.conf`，同名参数**最后一次出现生效**
- `postmaster.pid` 第 2 行 = 数据目录，第 4 行 = 实际监听端口，是判断 PG 真实状态最可靠的依据
- config 的 `redisPassword` 必须与 `scripts/redis.generated.conf` 的 `requirepass` 一致

## 3. 问题点总表

### A. 启动编排与进程管理

- A1 控制台停在「启动 PostgreSQL」不动：`pg_ctl -W` 拉起的 postgres 常驻并继承 `pg-start.out.log` / `.err` 句柄，`Start-Process -Wait` 等待进程树/句柄永不返回
  - 处置：改为 `-PassThru` + `WaitForExit(15000)`，只以 `pg_isready` 探活为准
- A2 「必须启动两次才成功」：`-W` 模式下 pg_ctl 退出码不等于 postmaster 状态，旧脚本见非 0 直接退出；第二次 `status` 跳过启动故成功
  - 处置：不据退出码判失败，未就绪自动重试一次（输出换独立文件避免句柄冲突）
- A3 自动重试报「其他服务器进程可能正在运行 / 文件被占用」：第一次已拉起 PG，重试时与日志文件句柄冲突
  - 处置：先探活再决定是否重试，重试用 `pg-start.out.log.retry`
- A4 `stop.bat` 杀不掉旧进程：过滤条件写成 `"python.exe"`，而 `Get-Process` 的 Name 不带 `.exe`，永远不匹配
  - 处置：改用 `$_.ProcessName -in @("python","redis-server")`
- A5 停服失败原因不可见：`taskkill ... 2>$null` 静默吞错
  - 处置：错误打到窗口，加 `Stop-Process -Force` 兜底与清理后校验
- A6 「celery 正常、web 完全没起来」：幂等判断只看「是否存在任意 python 进程」，celery 一启动 web 就被误判已在运行
  - 处置：新增 `Test-ServicePid`，按各服务 pid 文件 + 进程路径判断
- A7 残留进程守卫初版只报错不自愈
  - 处置：改为自动清理；最终收紧为「端口有监听 + 有本包 python + HTTP 不可用」才触发，避免误杀健康 celery

### B. 端口与配置漂移

- B1 本机：11/9 旧服务进程仍连 5433，config 已改回 5432；进程不重读配置
- B2 config 残留外部库字段 `dbHost` / `dbPort` / `dbUser` / `dbPassword`（uninstall 脚本本应移除）
  - 处置：删除，只保留 5 个本机键
- B3 212 服务器：`postgresql.conf` 末尾同时存在 `port = 5432` 与 `port = 5433`，PG 取最后一次生效 → 监听 5433，而 config 是 5432
  - 处置：端口写入改为检查**最后一个生效的 port 行**，不一致就追加覆盖
- B4 旧端口写入逻辑只检查「文件里是否存在目标端口」，不检查「最后生效的是哪一行」
- B5 PG 已在运行但端口不对时走「跳过启动」分支，连修正机会都没有
  - 处置：`status` 成功后读 `postmaster.pid` 第 4 行比对，不符则校验归属 → 停机 → 按正确端口重启
- B6 两台设备端口规划不同（8001/6380 vs 8000/6379），排查时需区分，不是故障

### C. 数据库与数据

- C1 `pgsql/data` 曾被重新 initdb，webodm 库与业务表一度不存在，需 createdb + migrate 重建；`data/media` 影像资产仍在
- C2 `pg.log` 出现「无法绑定 IPv4/IPv6 套接字: Permission denied」：旧 postmaster 占用 5432 或瞬时竞争；系统 TCP 排除区间为 54346–54445，不含 5432，排除端口保留问题
- C3 整包复制到新路径时 `postmaster.pid` / `postmaster.opts` 可能残留旧机器路径，需校验数据目录归属

### D. 健康检查与可观测性

- D1 `Invoke-WebRequest` 在端口无人监听时被系统代理兜底返回 HTTP 502，原逻辑「有响应即视为已起」误判成功
  - 处置：`Test-HttpOk` 用 TCP 直发最小 HTTP 请求绕过代理，仅 2xx/3xx/4xx 算就绪，5xx 不算
- D2 残留进程守卫的 HTTP 探活同样受代理影响，改用同一函数
- D3 启动失败只给笼统提示，缺真实原因
  - 处置：失败时打印 `pg-start.out.log` / `.err` / `.retry` / `pg.log` 尾部及端口、pid 状态
- D4 日志失控：`celery-worker.err.log` 曾刷到 18 MB，建议定期轮转

### E. PowerShell / Windows 环境坑

- E1 `Get-Process` 的 Name / ProcessName 不带 `.exe`
- E2 `$ErrorActionPreference = "Stop"` 下原生命令写 stderr 会被当终止性错误，清理/诊断段需临时降级 `Continue`
- E3 `Start-Process -RedirectStandardOutput/Error` 的句柄会被 pg_ctl 的孙进程 postgres 继承，导致覆盖、独占等待与重试冲突
- E4 PS 5.1 与 PS 7 行为差异；ps1 需 UTF-8 BOM；`pg.log` 为 GBK，SSH 读取需转码

### F. 跨设备与交付

- F1 `D:\WebODM-3.3.2-server-portable-win64` 是另一台设备；同一版脚本、两端不同根因，需分别定位
- F2 修复必须跨设备同步 `scripts\start.ps1`；212 上原脚本已备份为 `start.ps1.bak-20261110`

### G. 已排查并排除的原因（留档）

- `postgresql.auto.conf` 为空，非 `ALTER SYSTEM` 覆盖
- `postmaster.opts` 路径正确，非整包复制残留
- config 的 redisPassword 与 `redis.generated.conf` 的 requirepass 一致
- 进程权限/会话正常（同用户、Session 1、High Mandatory Level）
- `manage.py check` 通过，Django 2.2.27、waitress 可用
- 5432 不在系统 TCP 排除端口区间内

### H. 处理节点 / split-merge 任务相关

- H1 任务失败显示 `Cannot process dataset`，节点日志有 `[WinError 32] 另一个程序正在使用此文件`，且指向 `*_all.zip`：**不是影像数据问题，也不是内存不足**。`python39\Lib\site-packages\pyodm\api.py` 的 `Task.download_assets()` 在 `with zipfile.ZipFile(zip_path,"r")` 块内 `os.remove(zip_path)`；Windows 下 CPython 打开文件时无 `FILE_SHARE_DELETE`，句柄未关则删除必失败。`extractall()` 已成功，但异常被 LRE 判定为子任务失败，进而删掉远端成果、回退本地全量重跑。
  - 处置：把 `os.remove` 移到 `with` 外并 `try: os.remove(...) except OSError: pass`。NodeODX 发行包 `odx\venv\Lib\site-packages\pyodm\api.py` 有相同副本，必须一起改；上游 PyODM master 未修，升级依赖无效。WebODM 侧 pyodm 在 celery/web 常驻进程，改完需重启服务；节点侧 ODX 引擎每任务 spawn 新进程，新任务即生效。
  - 验收：`LRE: Downloading assets for` 次数 == `LRE: Downloaded and extracted assets for` 次数，无残留 `*_all.zip`。
- H2 子任务重建失败报 `renderdem: Error: No points` / `PDAL: Cannot determine reader for input file: D:\Program`：先查 `task.py` / 节点日志里的安装路径。含空格时 PDAL 命令行没加引号，`D:\Program Files\...` 被截成 `D:\Program`，地面点分类失败；兜底的 OpenPointClass 又需从 GitHub 下模型，内网不可达且异常处理有 `name 'model_url' is not defined`。只影响 `dtm=true` 的任务。
  - 处置：临时去掉 `dtm` 只留 `dsm`；根治需把节点迁到无空格目录（或建 junction 并以无空格路径启动）。注意 `dtm` 与 H1 是两个独立问题，修好 H1 不会让 `dtm` 任务变成功。
- H3 对集群任务点 WebODM 的「Restart」后，任务退化成单机全量重跑：ClusterODX 只在 `/task/new` 的 `augmentTaskOptions()` 注入 `sm-cluster`，`/task/restart` 直接转发不重写 options，而 WebODM 库里的 options 本就不含该项。重启后节点侧 `sm_cluster: None` → `splitmerge.py` 走 `local_workflow=True`，全部子模型压在单台节点。
  - 处置：重跑集群任务时显式补回 `sm-cluster: http://<cluster>:3000/`（该选项在 `/options` 可编辑列表内），或新建任务。`rerun-from` 只决定单阶段是否重跑，不跳过阶段，Restart 不等于续跑。
- H4 任务长时间停在「正在处理节点」不失败也不推进：`NodeConnectionError` 在 `app/models/task.py` 只记 warning「next tick 再试」。节点永久离线时任务会无限期停在 RUNNING。ClusterODX 的路由一旦 `routetable.add(uuid,node)` 就固定，节点离线不会触发重派。
- H5 子任务失败、父任务报 `Cannot process dataset`，节点侧 `error.log` 里能同时看到 `FileNotFoundError: ... DJI_xxx_V_.JPG.exif` 和 `RuntimeError: Can't read tracks manager file: ...\opensfm\tracks.csv`：split 阶段把照片复制进 `submodels/submodel_XXXX/images/` 时文件名被插入了一个下划线（`_V.JPG` → `_V_.JPG`），OpenSfM 写 exif 用改写后的名字、特征提取按原始名字读，对不上 → `tracks.csv` 没生成 → `opensfm reconstruct` 失败 → 子任务抛 `TaskFailedError`（该异常被有意排除在重试外）→ 父任务终止。与影像重叠、匹配质量无关。
  - 取证：只看父任务 console 只能看到 `Can't read tracks manager file` 这层表象，必须打开 `<odx data>\<任务uuid>\submodels\submodel_XXXX\error.log` 搜 `No such file`，确认 `.JPG` 与 `_.JPG` 的不一致。
  - 处置：偶发的一次原样重跑即可通过；同一张图反复出现时降低 `split`（如 600 → 400）以减少子模型数量与并发复制冲突，或把该照片改名后重新上传。完整链路见 `NodeODX/docs/TROUBLESHOOTING.md`。

## 4. 修复落地文件

- `scripts/start.ps1`：PG 启动去 `-Wait`、端口末行规范化、已运行实例端口自愈、失败自动重试与日志输出、`Test-HttpOk` / `Test-ServicePid` / `Test-PgOwnPostmaster`、残留进程守卫、健康检查改造
- `scripts/stop.ps1`：进程名过滤修正、taskkill 错误可见、`Stop-Process` 兜底
- `scripts/webodm.config.json`：清理外部库残留字段
- 仓库内 `deploy/server_package/` 保存上述修复后的脚本，打包时覆盖旧模板，避免重新打包丢失修复

## 5. 运维约定

- 标准重启顺序：`stop.bat` → `start.bat`
- 改任何配置后必须重启服务，运行中的进程不会重读
- 空库由脚本 createdb + migrate 重建，首个注册账号即管理员
- gitea 为内网自签证书，git 操作需 `-c http.sslVerify=false -c http.schannelCheckRevoke=false`
- 不要向 github `origin` 推送内部改动
