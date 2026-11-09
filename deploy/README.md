# WebODM 中文版部署工程（8020）

本目录是 8020 端口这套 WebODM 的**全部部署资产**，替代原先散落在
`C:\Users\Admin\Documents\Trae-CN\temp_20261104_01\` 的临时文件。

> 为什么不放在仓库根：`E:\project\WebODM` 已是 WebODM 官方仓库 clone
> （remote `https://github.com/WebODM/WebODM.git`）。把部署文件放进 `deploy/`
> 子目录，既不覆盖上游源码，也能让部署与源码同仓管理。

## 文件清单

| 文件 | 作用 |
| --- | --- |
| `docker-compose.yml` | 4 容器编排：`db` / `webapp` / `broker` / `worker`，对外 `8020:8000` |
| `Dockerfile.zh` | 在官方镜像 `webodm/webodm_webapp:latest` 上叠加中文化 |
| `patch_lang.py` | 构建期补丁：参数名/说明包 `_()`、参数名显示「中文名 (flag)」、用户菜单加语言切换 |
| `settings_override.py` | 默认语言 `LANGUAGE_CODE = 'zh-hans'` |
| `deploy.env` | `WO_SECRET_KEY`（部署密钥，勿提交到公共仓库） |
| `locale/zh_Hans/LC_MESSAGES/{django,djangojs}.po` | 简体中文词条（后端 471 条 / 前端 863 条，均 100% 译完） |

## 数据卷（不要改名，否则等于换库）

compose 项目名固定为 `webodm3`，命名卷随之固定：

- `webodm3_webodm3_dbdata` → PostgreSQL 数据目录
- `webodm3_webodm3_appmedia` → `/webodm/app/media`（任务原图、成果）

改名或换目录都会导致「看起来没数据」。迁移工程目录本身不影响卷。

## 常用命令

```powershell
# 启动 / 更新
cd E:\project\WebODM\deploy
docker compose --env-file deploy.env up -d

# 改了 .po 或 patch_lang.py 后重建镜像并切换容器
docker build -t webodm3-webapp:zh -f Dockerfile.zh .
docker compose --env-file deploy.env up -d --force-recreate webapp worker

# 状态 / 日志
docker compose ps
docker compose logs -f webapp
```

## 中文化维护流程

1. 改 `locale/zh_Hans/LC_MESSAGES/*.po`（术语见 WebUI `TERMINOLOGY.md`：正射影像 /
   金字塔 / 数字表面模型 / 数字地形模型 / 地面控制点 / 光束法平差 / 辐射定标，
   品牌与技术标识保留英文）。
2. 校验：`docker run --rm -v "$PWD/locale:/l" webodm/webodm_webapp:latest bash -lc "msgfmt --statistics -o /dev/null /l/zh_Hans/LC_MESSAGES/django.po"`。
3. 重建镜像（会执行 `compilemessages` → `webpack` → `collectstatic`）。
4. 打开 <http://localhost:8020/jsi18n/> 确认前端目录非空（全量约 10 万字节）。

## 节点接入

`WO_DEFAULT_NODES=0`：不自动加默认节点，节点由界面「处理节点」页维护。
当前节点：
- `192.168.5.212:3002`（远程 NodeODM，在线，82 项参数）
- `host.docker.internal:3002`（本机便携 NodeODM，已停用：进程与目录已清理，
  记录保留仅为两个历史任务保留处理节点出处）

## 汉化实现要点（排查用）

- WebODM 的 `JavaScriptCatalog` 只在 `<app>/locale` 找翻译，故镜像里做了
  `ln -sfn /webodm/locale /webodm/app/locale`，否则 `/jsi18n/` 为空。
- 参数名/说明由处理节点下发（英文），所以 `ProcessingNodeOption.jsx` 里包了 `_()`；
  `formatOptionName()` 让标签显示成 `中文名 (flag)`，flag 始终可见。
- `webpack` 产物在 `app/static/app/bundles/`，必须再 `collectstatic` 到
  `build/static`，否则页面仍引用旧哈希文件。
