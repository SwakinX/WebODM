import datetime
import ipaddress
import json
import logging
import os
import re
import shutil
import socket
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import urlparse

import requests
from django.conf import settings
from django.contrib.auth.decorators import login_required
from django.http import HttpResponse
from django.shortcuts import render
from django.views.decorators.http import require_POST
from guardian.shortcuts import assign_perm, get_objects_for_user

from app.plugins import PluginBase, Menu, MountPoint
from app.plugins.functions import get_plugin_by_name
from nodeodm.models import ProcessingNode

logger = logging.getLogger('app.logger')

UUID_RE = re.compile(r'^[0-9a-fA-F-]{36}$')

# NodeODM 任务状态码（NodeODX libs/Task.js 的 statusCodes）
STATUS_QUEUED, STATUS_RUNNING, STATUS_FAILED, STATUS_COMPLETED, STATUS_CANCELED = 10, 20, 30, 40, 50
TERMINAL_STATUS_CODES = (STATUS_FAILED, STATUS_COMPLETED, STATUS_CANCELED)

# 单节点一次最多展示的任务数（防止老节点积压上千任务拖垮面板）
MAX_TASKS_PER_NODE = 200
# 端口扫描上限：/20 = 4096 个地址；更大的网段会长时间占满线程池
MAX_SCAN_ADDRESSES = 4096

# 扫描默认端口：NodeODX 便携包 deploy.ps1 的部署默认端口（3000 已留给 ClusterODX）
DEFAULT_SCAN_PORT = 3001


def default_node_label(hostname):
    """节点默认别名：IPv4 用最后一段（192.168.5.211 -> 211），非 IPv4 用主机名本身。"""
    host = (hostname or '').strip()
    parts = host.split('.')
    if len(parts) == 4:
        try:
            if all(p.isdigit() and 0 <= int(p) <= 255 for p in parts):
                return parts[-1]
        except (ValueError, TypeError):
            pass
    return host or 'node'


def display_label(node):
    """列表展示用别名：旧默认值 host:port 也显示为 IP 尾数，用户自定义名称原样保留。"""
    raw = (node.label or '').strip()
    legacy = '{}:{}'.format(node.hostname, node.port)
    if not raw or raw == legacy:
        return default_node_label(node.hostname)
    return raw


def JsonResponse(payload, status=200):
    return HttpResponse(json.dumps(payload, ensure_ascii=False), content_type='application/json', status=status)


def node_request(node, path, method='GET', timeout=6, json_body=None):
    """
    直连 NodeODX 节点 REST API（token 走 query 参数，与 NodeODM 鉴权约定一致）。
    NodeODX v2 的写操作（cancel/remove/restart）是 POST /task/<op> + uuid 在请求体。
    :return: (ok, data)  ok=False 时 data 为错误描述字符串
    """
    url = "http://{}:{}{}".format(node.hostname, node.port, path)
    try:
        if method == 'GET':
            r = requests.get(url, params={'token': node.token}, timeout=timeout)
        elif json_body is not None:
            r = requests.post(url, params={'token': node.token}, json=json_body, timeout=timeout)
        else:
            r = requests.post(url, params={'token': node.token}, timeout=timeout)
        try:
            data = r.json()
        except ValueError:
            return (False, "HTTP {}（非 JSON 响应）".format(r.status_code))
        # NodeODX 业务错误统一为 200 + {success:false, error:...}
        if isinstance(data, dict) and data.get('success') is False:
            return (False, data.get('error') or '未知错误')
        return (r.status_code == 200, data)
    except Exception as e:
        return (False, str(e))


def get_user_nodes(user):
    return get_objects_for_user(user, 'view_processingnode', ProcessingNode, accept_global_perms=False)


def can_manage(user):
    # 删除类操作只允许管理员（节点任务删除是破坏性操作）
    return user.is_superuser


def cluster_request(url, password, path, method='GET', body=None):
    """
    调 ClusterODX admin web 接口（Basic 认证用户固定 admin，未设密码时无鉴权）。
    :return: (ok, data)  ok=False 时 data 为错误描述字符串
    """
    auth = ('admin', password) if password else None
    try:
        if method == 'GET':
            r = requests.get(url + path, auth=auth, timeout=8)
        else:
            r = requests.request(method, url + path, json=body or {}, auth=auth, timeout=10)
        try:
            data = r.json()
        except ValueError:
            return (False, 'HTTP {}（非 JSON 响应）'.format(r.status_code))
        if r.status_code == 401:
            return (False, '认证失败（admin 密码不正确）')
        return (r.status_code == 200, data)
    except Exception as e:
        return (False, str(e))


def sync_cluster_locks():
    """
    把当前派发时段规则同步到 ClusterODX 的节点锁定状态。

    - 未配置集群：直接返回，WebODM 侧的派发过滤仍照常生效。
    - 只接管「规则托管的节点」：记录上次由规则锁定的 name 集合，
      避免解锁管理员在 ClusterODX 里手工锁定的节点。
    - 幂等：每次全量算出期望集合，只对状态不一致的节点发请求。
    """
    from app.dispatch_rules import get_store, LOCKED_KEY, get_blocked_node_keys

    store = get_store()
    cluster_url = (store.get_string('cluster_url') or '').strip().rstrip('/')
    cluster_pwd = store.get_string('cluster_pass') or ''
    if not cluster_url:
        return {'configured': False, 'applied': False}

    blocked = set(get_blocked_node_keys())
    try:
        prev_locked = set(json.loads(store.get_string(LOCKED_KEY, '[]') or '[]'))
    except (ValueError, TypeError):
        prev_locked = set()

    ok, nodes = cluster_request(cluster_url, cluster_pwd, '/r/node/list')
    if not ok or not isinstance(nodes, list):
        return {'configured': True, 'applied': False, 'error': str(nodes)}

    name_to_number, current_locked = {}, set()
    for idx, node in enumerate(nodes, 1):
        if not isinstance(node, dict):
            continue
        name = (node.get('name') or '').strip()
        if name:
            name_to_number[name] = idx
        if node.get('isLocked'):
            current_locked.add(name)

    known = set(name_to_number)
    to_lock = (blocked - current_locked) & known
    to_unlock = (prev_locked - blocked) & current_locked & known

    applied = []
    for action, names in (('lock', to_lock), ('unlock', to_unlock)):
        for name in sorted(names):
            okc, _ = cluster_request(cluster_url, cluster_pwd,
                                     '/r/node/' + action,
                                     method='POST', body={'number': name_to_number[name]})
            if okc:
                applied.append((action, name))

    locked_names = ((prev_locked & blocked) | {n for a, n in applied if a == 'lock'})
    locked_names -= {n for a, n in applied if a == 'unlock'}
    store.set_string(LOCKED_KEY, json.dumps(sorted(locked_names)))
    return {'configured': True, 'applied': True,
            'blocked': sorted(blocked), 'locked': sorted(locked_names),
            'actions': applied}


# 服务器文件导入：允许的任务文件扩展名
IMPORT_ALLOWED_EXT = ('.zip', '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.txt')


def serverfiles_root(plugin):
    """导入根目录：默认 <MEDIA_ROOT>/imports（即包内 data\\media\\imports），可经 GlobalDataStore 覆盖。"""
    store = plugin.get_global_data_store()
    root = (store.get_string('import_root') or '').strip() or os.path.join(settings.MEDIA_ROOT, 'imports')
    root = os.path.abspath(root)
    # 首次使用时自动建立，避免选择器一打开就报「目录不存在」
    try:
        os.makedirs(root, exist_ok=True)
    except OSError as e:
        logger.warning('无法创建服务器导入目录 %s：%s', root, e)
    return root


def safe_relpath(root, rel):
    """把相对路径安全解析到 root 之下，防目录穿越。越界返回 None。"""
    if rel is None:
        return None
    p = os.path.abspath(os.path.join(root, rel))
    if p != os.path.abspath(root) and not p.startswith(os.path.abspath(root) + os.sep):
        return None
    return p


class Plugin(PluginBase):
    def include_js_files(self):
        return ['main.js']

    def cluster_cfg(self):
        """ClusterODX admin web 地址与密码（存 GlobalDataStore，服务器侧）。"""
        store = self.get_global_data_store()
        url = (store.get_string('cluster_url') or '').strip().rstrip('/')
        pwd = store.get_string('cluster_pass') or ''
        return url, pwd

    def main_menu(self):
        return [Menu("节点管理", self.public_url(""), "fa fa-server fa-fw")]

    def app_mount_points(self):
        @login_required
        def main(request):
            resp = render(request, self.template_path("nodefleet.html"), {
                'title': '节点管理',
                'can_manage': can_manage(request.user),
            })
            # 禁用浏览器启发式缓存：否则插件页面更新后，普通刷新/菜单跳转可能仍显示旧页面
            resp['Cache-Control'] = 'no-cache, no-store, must-revalidate'
            resp['Pragma'] = 'no-cache'
            resp['Expires'] = '0'
            return resp

        @login_required
        def api_nodes(request):
            """
            ?probe=1：并行直连各节点 /info 拉实时资源（内存/CPU/实时队列），耗时取决于节点可达性。
            不带 probe：仅返回 DB 数据，立即响应——页面秒开，前端随后再调 probe 在后台更新状态。
            """
            from app.dispatch_rules import get_blocked_node_ids, load_manual_paused
            blocked = sorted(get_blocked_node_ids())
            manual_paused = load_manual_paused()
            probe = request.GET.get('probe') == '1'
            pk_only = request.GET.get('pk')
            manage = can_manage(request.user)
            nodes = list(get_user_nodes(request.user))
            if probe and pk_only:
                try:
                    pk = int(pk_only)
                except (TypeError, ValueError):
                    return JsonResponse({'error': '节点 ID 不合法'}, status=400)
                nodes = [n for n in nodes if n.pk == pk]   # 单节点检测

            def base_row(node):
                # 绑定在本节点上的未终态任务数（删除节点确认框用）
                busy = node.task_set.exclude(status__in=[30, 40, 50]).count()
                d = {
                    'id': node.id,
                    'label': display_label(node),
                    'hostname': node.hostname,
                    'port': node.port,
                    'online': bool(node.is_online()),
                    'engine': node.engine or '',
                    'engineVersion': node.engine_version or '',
                    'queueCount': node.queue_count,
                    'maxParallelTasks': None,
                    'cpuCores': None,
                    'totalMemory': None,
                    'availableMemory': None,
                    'maxImages': node.max_images,
                    'boundTasks': busy,
                    'error': '',
                    'fresh': False,
                }
                # 控制台 URL 含 token，改由 api/node/<pk>/console 按需返回，
                # 不再随节点列表下发到页面 HTML / 浏览器缓存
                return d

            if not probe:
                rows = sorted((base_row(n) for n in nodes), key=lambda d: d['label'])
                return JsonResponse({'nodes': rows, 'canManage': manage, 'fresh': False,
                                     'blocked': blocked, 'manualPaused': manual_paused})

            def fetch(node):
                d = base_row(node)
                ok, info = node_request(node, '/info')
                if ok and isinstance(info, dict):
                    d.update({
                        'online': True,
                        'fresh': True,
                        'engine': info.get('engine') or d['engine'],
                        'engineVersion': info.get('engineVersion') or d['engineVersion'],
                        'queueCount': info.get('taskQueueCount', d['queueCount']),
                        'maxParallelTasks': info.get('maxParallelTasks'),
                        'cpuCores': info.get('cpuCores'),
                        'totalMemory': info.get('totalMemory'),
                        'availableMemory': info.get('availableMemory'),
                        'maxImages': info.get('maxImages', d['maxImages']),
                    })
                else:
                    d['online'] = False
                    msg = str(info)
                    if 'timed out' in msg or 'Timeout' in msg:
                        d['error'] = '连接超时：节点可能未开机或服务未启动'
                    elif 'refused' in msg or 'Max retries' in msg:
                        d['error'] = '无法连接：节点服务未运行或防火墙未放行'
                    else:
                        d['error'] = msg[:120]
                return d

            with ThreadPoolExecutor(max_workers=16) as ex:
                rows = list(ex.map(fetch, nodes))
            rows.sort(key=lambda d: d['label'])
            return JsonResponse({'nodes': rows, 'canManage': manage, 'fresh': True,
                                 'blocked': blocked, 'manualPaused': manual_paused})

        @login_required
        def api_node_console(request, pk):
            """返回节点控制台 URL（含 token），仅管理员；避免 token 出现在页面 HTML / 浏览器缓存。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可打开节点控制台'}, status=403)
            node = get_user_nodes(request.user).filter(pk=pk).first()
            if node is None:
                return JsonResponse({'error': '节点不存在或无权限'}, status=404)
            url = "http://{}:{}/{}".format(
                node.hostname, node.port,
                "?token={}".format(node.token) if node.token else "")
            return JsonResponse({'url': url})

        @login_required
        def api_node_tasks(request, pk):
            """列出节点上的全部任务（uuid -> 逐个拉 info，最多 MAX_TASKS_PER_NODE 个）。"""
            node = get_user_nodes(request.user).filter(pk=pk).first()
            if node is None:
                return JsonResponse({'error': '节点不存在或无权限'}, status=404)

            ok, lst = node_request(node, '/task/list')
            if not ok or not isinstance(lst, list):
                return JsonResponse({'error': '无法连接节点：{}'.format(lst)}, status=502)

            uuids = [t['uuid'] for t in lst if isinstance(t, dict) and t.get('uuid')][:MAX_TASKS_PER_NODE]

            def fetch_info(u):
                ok2, info = node_request(node, '/task/{}/info'.format(u))
                if ok2 and isinstance(info, dict):
                    st = info.get('status') or {}
                    return {
                        'uuid': u, 'ok': True,
                        'name': info.get('name') or u,
                        'dateCreated': info.get('dateCreated'),
                        'processingTime': info.get('processingTime'),
                        'imagesCount': info.get('imagesCount'),
                        'progress': info.get('progress'),
                        'statusCode': st.get('code'),
                        'errorMessage': st.get('errorMessage') or '',
                    }
                return {'uuid': u, 'ok': False, 'error': str(info)}

            with ThreadPoolExecutor(max_workers=16) as ex:
                tasks = list(ex.map(fetch_info, uuids))
            tasks.sort(key=lambda t: t.get('dateCreated') or 0, reverse=True)
            return JsonResponse({'tasks': tasks, 'total': len(lst), 'shown': len(uuids)})

        @login_required
        @require_POST
        def api_node_rename(request, pk):
            """重命名节点（对应 ProcessingNode.label，即后台管理页的"标签"字段）。仅管理员。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可重命名节点'}, status=403)
            node = get_user_nodes(request.user).filter(pk=pk).first()
            if node is None:
                return JsonResponse({'error': '节点不存在或无权限'}, status=404)
            label = (request.POST.get('label') or '').strip()
            if len(label) > 64:
                return JsonResponse({'error': '名称过长（64 字符以内）'}, status=400)
            if not label:
                label = default_node_label(node.hostname)   # 留空恢复默认（IP 尾数）
            node.label = label
            node.save()
            return JsonResponse({'success': True, 'label': node.label})

        @login_required
        @require_POST
        def api_node_delete(request, pk):
            """从 WebODM 中删除节点记录（不影响节点机器本身运行）。仅管理员。

            节点上未终态任务解除绑定：auto 任务自动转投其他在线节点；
            手动指定该节点的任务将等待节点恢复（不会丢数据）。
            """
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可删除节点'}, status=403)
            node = get_user_nodes(request.user).filter(pk=pk).first()
            if node is None:
                return JsonResponse({'error': '节点不存在或无权限'}, status=404)
            label = node.label
            busy = node.task_set.exclude(status__in=[30, 40, 50]).count()
            node.delete()   # 触发 processing_node_removed 信号，任务解绑
            return JsonResponse({'success': True, 'label': label, 'busy': busy})

        @login_required
        @require_POST
        def api_node_task_remove(request, pk, uuid):
            """删除节点上的单个任务文件（破坏性操作，仅管理员）。

            NodeODX v2 路由为 POST /task/remove（uuid 在 JSON 请求体），
            非 NodeODM 上游的 /task/<uuid>/remove 路径参数形式。
            """
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可删除节点任务'}, status=403)
            if not UUID_RE.match(uuid or ''):
                return JsonResponse({'error': 'uuid 格式不合法'}, status=400)
            node = get_user_nodes(request.user).filter(pk=pk).first()
            if node is None:
                return JsonResponse({'error': '节点不存在或无权限'}, status=404)
            ok, data = node_request(node, '/task/remove', method='POST', json_body={'uuid': uuid})
            if ok:
                return JsonResponse({'success': True})
            if 'not found' in str(data):
                return JsonResponse({'error': '该任务已不存在（可能已被自动清理）'}, status=410)
            return JsonResponse({'error': '删除失败：{}'.format(data)}, status=502)

        @login_required
        @require_POST
        def api_node_cleanup(request, pk):
            """
            一键清理节点上全部终态任务（失败/完成/取消），保留排队与运行中的任务。
            对应"资源不足时手动腾空间"的场景。
            """
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可清理节点任务'}, status=403)
            node = get_user_nodes(request.user).filter(pk=pk).first()
            if node is None:
                return JsonResponse({'error': '节点不存在或无权限'}, status=404)

            ok, lst = node_request(node, '/task/list')
            if not ok or not isinstance(lst, list):
                return JsonResponse({'error': '无法连接节点：{}'.format(lst)}, status=502)
            uuids = [t['uuid'] for t in lst if isinstance(t, dict) and t.get('uuid')]

            def terminal(u):
                ok2, info = node_request(node, '/task/{}/info'.format(u))
                if ok2 and isinstance(info, dict):
                    st = info.get('status') or {}
                    return (u, st.get('code') in TERMINAL_STATUS_CODES)
                return (u, False)

            with ThreadPoolExecutor(max_workers=16) as ex:
                checked = list(ex.map(terminal, uuids))
            to_remove = [u for u, is_terminal in checked if is_terminal]

            removed, failed = 0, []
            for u in to_remove:
                ok3, data = node_request(node, '/task/{}/remove'.format(u), method='POST')
                if ok3:
                    removed += 1
                else:
                    failed.append({'uuid': u, 'error': str(data)})
            return JsonResponse({'success': True, 'removed': removed,
                                 'keptRunning': len(uuids) - len(to_remove), 'failed': failed})

        @login_required
        @require_POST
        def api_scan(request):
            """
            端口扫描：探测网段内指定端口，识别 NodeODX 节点（GET /info 含 version+engine 即命中）。
            仅管理员。参数：cidr（如 192.168.1.0/24 或单 IP）、port（默认 3001，即便携包部署默认端口）。
            只报结果，不自动入库；由前端逐个/批量调 api_add 确认后创建。
            """
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可扫描'}, status=403)
            cidr = (request.POST.get('cidr') or '').strip()
            try:
                port = int(request.POST.get('port') or DEFAULT_SCAN_PORT)
                if not (1 <= port <= 65535):
                    raise ValueError
            except (TypeError, ValueError):
                return JsonResponse({'error': '端口不合法'}, status=400)
            if not cidr:
                return JsonResponse({'error': '请填写网段或 IP'}, status=400)
            try:
                net = ipaddress.ip_network(cidr, strict=False)
            except ValueError as e:
                return JsonResponse({'error': '网段格式不合法：{}'.format(e)}, status=400)
            if net.num_addresses > MAX_SCAN_ADDRESSES:
                return JsonResponse({'error': '网段过大（最多 /20，{} 个地址）'.format(MAX_SCAN_ADDRESSES)}, status=400)

            hosts = [str(h) for h in net.hosts()] if net.num_addresses > 2 else [str(net.network_address)]
            scan_timeout = 0.5

            def probe(ip):
                s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                s.settimeout(scan_timeout)
                try:
                    s.connect((ip, port))
                    return ip
                except OSError:
                    return None
                finally:
                    s.close()

            with ThreadPoolExecutor(max_workers=64) as ex:
                open_ips = [ip for ip in ex.map(probe, hosts) if ip]

            existing = set(ProcessingNode.objects.values_list('hostname', 'port'))

            def identify(ip):
                d = {'ip': ip, 'port': port, 'nodeodx': False, 'existing': False,
                     'engine': '', 'engineVersion': ''}
                try:
                    r = requests.get("http://{}:{}/info".format(ip, port), timeout=3)
                    if r.status_code == 200 and isinstance(r.json(), dict):
                        info = r.json()
                        if info.get('version'):
                            d['nodeodx'] = True
                            d['engine'] = info.get('engine') or ''
                            d['engineVersion'] = info.get('engineVersion') or ''
                except Exception:
                    pass
                d['existing'] = (ip, port) in existing
                return d

            with ThreadPoolExecutor(max_workers=16) as ex:
                found = list(ex.map(identify, open_ips))
            found.sort(key=lambda d: tuple(int(x) for x in d['ip'].split('.')))
            return JsonResponse({'found': found, 'scanned': len(hosts)})

        @login_required
        @require_POST
        def api_add(request):
            """手动/扫描结果添加节点（仅管理员）。参数：hostname、port、token(可选)、label(可选)。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可添加节点'}, status=403)
            hostname = (request.POST.get('hostname') or '').strip()
            try:
                port = int(request.POST.get('port'))
            except (TypeError, ValueError):
                return JsonResponse({'error': '端口不合法'}, status=400)
            token = (request.POST.get('token') or '').strip()
            label = (request.POST.get('label') or '').strip()
            if not hostname:
                return JsonResponse({'error': '请填写 IP 或主机名'}, status=400)
            if not label:
                label = default_node_label(hostname)

            if ProcessingNode.objects.filter(hostname=hostname, port=port).exists():
                return JsonResponse({'error': '节点已存在'}, status=409)
            # 添加前探活 + 验明身份（带 token 重试一次）
            ok, info = node_request(ProcessingNode(hostname=hostname, port=port, token=token), '/info')
            if not ok or not isinstance(info, dict) or not info.get('version'):
                return JsonResponse({'error': '无法连接或不是 NodeODX 节点：{}'.format(info)}, status=400)

            node = ProcessingNode.objects.create(hostname=hostname, port=port, token=token, label=label)
            # 管理员可见即可（superuser 直通 guardian）；同时给所在组授 view，普通用户可见
            from django.contrib.auth.models import Group
            for g in Group.objects.all():
                assign_perm('view_processingnode', g, node)

            # 默认加入 ClusterODX 集群（已配置 admin 地址时）
            cluster = 'skipped'
            cluster_url, cluster_pwd = self.cluster_cfg()
            if cluster_url:
                okc, datac = cluster_request(cluster_url, cluster_pwd, '/r/node/add', method='POST',
                                             body={'hostname': node.hostname, 'port': node.port,
                                                   'token': node.token or ''})
                if okc and isinstance(datac, dict) and datac.get('success'):
                    cluster = 'joined'
                else:
                    cluster = 'failed:{}'.format(datac)
            return JsonResponse({'success': True, 'id': node.id, 'label': node.label,
                                 'cluster': cluster})

        @login_required
        def api_cluster(request):
            """ClusterODX 集群状态与成员列表（密码仅服务器侧保存，不下发前端）。"""
            cluster_url, cluster_pwd = self.cluster_cfg()
            out = {'configured': bool(cluster_url), 'url': cluster_url, 'reachable': False,
                   'error': '', 'info': None, 'nodes': [], 'hasPassword': bool(cluster_pwd)}
            if not cluster_url:
                return JsonResponse(out)
            ok, info = cluster_request(cluster_url, cluster_pwd, '/r/info')
            if not ok:
                out['error'] = str(info)
                return JsonResponse(out)
            out['reachable'] = True
            out['info'] = info if isinstance(info, dict) else {}
            ok2, nodes = cluster_request(cluster_url, cluster_pwd, '/r/node/list')
            if ok2 and isinstance(nodes, list):
                out['nodes'] = [{
                    'name': n.get('name', ''),
                    'online': bool(n.get('isOnline')),
                    'locked': bool(n.get('isLocked')),
                    'autoSpawned': bool(n.get('isAutoSpawned')),
                    'queue': n.get('getTaskQueueCount'),
                    'maxParallel': n.get('getMaxParallelTasks'),
                    'version': n.get('getVersion') or '',
                } for n in nodes if isinstance(n, dict)]
            else:
                out['error'] = str(nodes)
            return JsonResponse(out)

        @login_required
        @require_POST
        def api_cluster_config(request):
            """保存集群 admin 地址与密码并立即测试连通性。仅管理员。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可配置集群'}, status=403)
            url = (request.POST.get('url') or '').strip().rstrip('/')
            pwd = request.POST.get('password')
            if pwd is None:
                pwd = self.cluster_cfg()[1]   # 未填密码 = 沿用原密码
            if url and not url.startswith('http://') and not url.startswith('https://'):
                url = 'http://' + url
            if url:
                parsed = urlparse(url)
                # 只允许 http(s) 且带主机名，挡掉 file://、gopher:// 等 SSRF 载体；
                # 不限制 IP 段，避免影响内网多网段部署
                if parsed.scheme not in ('http', 'https') or not parsed.hostname:
                    return JsonResponse({'error': '集群地址必须是 http(s)://主机[:端口] 形式'}, status=400)
            store = self.get_global_data_store()
            store.set_string('cluster_url', url)
            store.set_string('cluster_pass', pwd)
            if not url:
                return JsonResponse({'success': True, 'reachable': False, 'message': '已清空集群配置'})
            ok, data = cluster_request(url, pwd, '/r/info')
            if ok and isinstance(data, dict):
                return JsonResponse({'success': True, 'reachable': True,
                                     'message': '连接成功：{} v{}'.format(data.get('name', 'ClusterODX'), data.get('version', '?'))})
            return JsonResponse({'success': True, 'reachable': False,
                                 'message': '已保存，但连接失败：{}'.format(data)})

        @login_required
        @require_POST
        def api_cluster_sync(request):
            """把 WebODM 中尚未加入集群的节点批量注册进 ClusterODX。仅管理员。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可同步'}, status=403)
            cluster_url, cluster_pwd = self.cluster_cfg()
            if not cluster_url:
                return JsonResponse({'error': '未配置 ClusterODX 地址'}, status=400)
            ok, nodes = cluster_request(cluster_url, cluster_pwd, '/r/node/list')
            if not ok or not isinstance(nodes, list):
                return JsonResponse({'error': '无法读取集群节点：{}'.format(nodes)}, status=502)
            in_cluster = set(n.get('name', '') for n in nodes if isinstance(n, dict))
            added, skipped, failed = 0, 0, []
            for node in get_user_nodes(request.user):
                key = '{}:{}'.format(node.hostname, node.port)
                if key in in_cluster:
                    skipped += 1
                    continue
                ok2, data = cluster_request(cluster_url, cluster_pwd, '/r/node/add', method='POST',
                                            body={'hostname': node.hostname, 'port': node.port,
                                                  'token': node.token or ''})
                if ok2 and isinstance(data, dict) and data.get('success'):
                    added += 1
                else:
                    failed.append({'node': key, 'error': str(data)})
            return JsonResponse({'success': True, 'added': added, 'skipped': skipped, 'failed': failed})

        @login_required
        def api_csrf(request):
            """给插件前端 main.js 提供 CSRF 令牌（同步设置 cookie）。"""
            from django.middleware.csrf import get_token
            return JsonResponse({'csrf': get_token(request)})

        @login_required
        def api_projects(request):
            from app.models import Project
            projects = get_objects_for_user(request.user, 'view_project', Project, accept_global_perms=False)
            return JsonResponse({'projects': [{'id': p.id, 'name': p.name} for p in projects]})

        @login_required
        def api_serverfiles(request):
            """列出导入根目录下的子目录与文件（仅限管理员）。?path= 相对路径用于下钻。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可浏览服务器文件'}, status=403)
            plugin = get_plugin_by_name('nodefleet')
            root = serverfiles_root(plugin)
            rel = request.GET.get('path', '')
            target = safe_relpath(root, rel)
            if target is None:
                return JsonResponse({'error': '路径越界'}, status=400)
            if not os.path.isdir(target):
                return JsonResponse({'error': '目录不存在'}, status=404)
            dirs, files = [], []
            try:
                for name in sorted(os.listdir(target)):
                    fp = os.path.join(target, name)
                    if os.path.isdir(fp):
                        dirs.append(name)
                    else:
                        st = os.stat(fp)
                        files.append({'name': name, 'size': st.st_size,
                                      'mtime': int(st.st_mtime * 1000)})
            except OSError as e:
                return JsonResponse({'error': str(e)}, status=500)
            cur = rel.replace('\\', '/').strip('/')
            return JsonResponse({'path': cur, 'dirs': dirs, 'files': files, 'root': root})

        @login_required
        @require_POST
        def api_serverfiles_import(request):
            """把服务器上的文件直接导入为某个项目的任务（文件服务器侧复制，无需上传）。仅管理员。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可导入'}, status=403)
            from app.models import Project, Task
            plugin = get_plugin_by_name('nodefleet')
            root = serverfiles_root(plugin)
            rel = request.POST.get('dir', '')
            d = safe_relpath(root, rel)
            if d is None or not os.path.isdir(d):
                return JsonResponse({'error': '目录不合法或不存在'}, status=400)
            files = [f for f in request.POST.getlist('files')]
            files = [f for f in files if safe_relpath(root, os.path.join(rel, f))
                     and os.path.isfile(os.path.join(d, f))]
            files = [f for f in files if os.path.splitext(f)[1].lower() in IMPORT_ALLOWED_EXT]
            if not files:
                return JsonResponse({'error': '没有可导入的文件（支持 zip/图片/txt）'}, status=400)
            try:
                pid = int(request.POST.get('project'))
            except (TypeError, ValueError):
                return JsonResponse({'error': '请选择目标项目'}, status=400)
            project = get_objects_for_user(request.user, 'view_project', Project, accept_global_perms=False).filter(pk=pid).first()
            if project is None:
                return JsonResponse({'error': '项目不存在或无权限'}, status=404)
            name = (request.POST.get('name') or '').strip() or (files[0] if len(files) == 1 else '服务器导入 ×{}'.format(len(files)))
            task = Task.objects.create(project=project, name=name, auto_processing_node=True, partial=True)
            dst_dir = task.task_path()
            os.makedirs(dst_dir, exist_ok=True)
            for f in files:
                shutil.copy2(os.path.join(d, f), os.path.join(dst_dir, f))
            task.partial = False
            task.images_count = len(task.scan_images())
            task.update_size()
            task.save()
            return JsonResponse({'success': True, 'task_id': str(task.id), 'project': project.pk,
                                 'images_count': task.images_count})

        @login_required
        @require_POST
        def api_node_pause(request, pk):
            """手动暂停/恢复节点的自动派发（仅管理员），保存后立即同步集群锁定。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可暂停节点派发'}, status=403)
            node = get_user_nodes(request.user).filter(pk=pk).first()
            if node is None:
                return JsonResponse({'error': '节点不存在或无权限'}, status=404)
            from app.dispatch_rules import set_manual_paused, get_blocked_node_ids
            paused = str(request.POST.get('paused') or '').lower() in ('1', 'true', 'yes')
            manual = set_manual_paused(pk, paused)
            cluster_result = None
            try:
                cluster_result = sync_cluster_locks()
            except Exception as e:
                logger.warning('手动暂停同步集群失败：%s', e)
            return JsonResponse({'success': True, 'paused': paused,
                                 'manualPaused': manual,
                                 'blocked': sorted(get_blocked_node_ids()),
                                 'cluster': cluster_result})

        @login_required
        def api_dispatch_rules(request):
            """派发时段规则：规则列表、可选节点、当前生效状态。"""
            from app.dispatch_rules import load_rules, get_blocked_node_ids, is_rule_active, load_manual_paused
            now = datetime.datetime.now()
            rules = load_rules()
            nodes = [{'id': n.id,
                      'label': display_label(n),
                      'host': '{}:{}'.format(n.hostname, n.port)}
                     for n in get_user_nodes(request.user)]
            return JsonResponse({
                'rules': rules,
                'nodes': sorted(nodes, key=lambda d: d['label']),
                'now': now.strftime('%H:%M'),
                'weekday': now.weekday(),
                'blocked': sorted(get_blocked_node_ids()),
                'active': [r['id'] for r in rules if is_rule_active(r, now)],
                'canManage': can_manage(request.user),
                'clusterConfigured': bool(self.cluster_cfg()[0]),
                'manualPaused': load_manual_paused(),
            })

        @login_required
        @require_POST
        def api_dispatch_rules_save(request):
            """整体保存规则（仅管理员），保存后立刻同步一次集群锁定。"""
            if not can_manage(request.user):
                return JsonResponse({'error': '仅管理员可修改派发规则'}, status=403)
            from app.dispatch_rules import save_rules, normalize_rule
            try:
                data = json.loads(request.POST.get('rules') or '[]')
            except ValueError:
                return JsonResponse({'error': '规则数据不是合法 JSON'}, status=400)
            if not isinstance(data, list):
                return JsonResponse({'error': '规则数据必须是数组'}, status=400)
            normalized = [r for r in (normalize_rule(x) for x in data) if r]
            if len(normalized) != len(data):
                return JsonResponse({'error': '存在格式不合法的规则（检查时间段格式）'}, status=400)
            saved = save_rules(normalized)
            cluster_result = None
            try:
                cluster_result = sync_cluster_locks()
            except Exception as e:
                logger.warning('保存规则后同步集群失败：%s', e)
            return JsonResponse({'success': True, 'rules': saved, 'cluster': cluster_result})

        return [
            MountPoint('$', main),
            MountPoint('api/nodes$', api_nodes),
            MountPoint('api/node/(?P<pk>\\d+)/console$', api_node_console),
            MountPoint('api/node/(?P<pk>\\d+)/tasks$', api_node_tasks),
            MountPoint('api/node/(?P<pk>\\d+)/task/(?P<uuid>[0-9a-zA-Z-]{36})/remove$', api_node_task_remove),
            MountPoint('api/node/(?P<pk>\\d+)/cleanup$', api_node_cleanup),
            MountPoint('api/node/(?P<pk>\\d+)/rename$', api_node_rename),
            MountPoint('api/node/(?P<pk>\\d+)/delete$', api_node_delete),
            MountPoint('api/scan$', api_scan),
            MountPoint('api/add$', api_add),
            MountPoint('api/cluster$', api_cluster),
            MountPoint('api/cluster/config$', api_cluster_config),
            MountPoint('api/cluster/sync$', api_cluster_sync),
            MountPoint('api/dispatch-rules$', api_dispatch_rules),
            MountPoint('api/dispatch-rules/save$', api_dispatch_rules_save),
            MountPoint('api/node/(?P<pk>\\d+)/pause$', api_node_pause),
            MountPoint('api/projects$', api_projects),
            MountPoint('api/serverfiles$', api_serverfiles),
            MountPoint('api/serverfiles/import$', api_serverfiles_import),
            MountPoint('api/csrf$', api_csrf),
        ]
