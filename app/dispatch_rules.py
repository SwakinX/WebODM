# -*- coding: utf-8 -*-
"""
节点派发时段规则：规则存取、时段判定、当前禁用节点计算。

设计要点：
 - 规则存 app.plugins.data_store.GlobalDataStore（namespace=nodefleet），
   与 nodefleet 插件的 cluster_url / cluster_pass 同一份存储，无需新增 model/migration。
 - 时间固定按「服务器本地时间」用 datetime.datetime.now()，不用 Django 的
   timezone.localtime()：settings.TIME_ZONE='Etc/UTC'、USE_TZ=True，localtime()
   会得到 UTC，与需求不符。
 - 只影响「自动派发时挑选节点」，不改 is_online()、不动已绑定节点，
   所以排队中/运行中的任务不受影响，完成后照常走完处理流程。
 - 规则模式：block（禁用，默认）/ allow（例外白名单，优先级更高）。
   多条规则任一命中即禁用；命中任一生效的 allow 规则则放行。
"""
from __future__ import unicode_literals

import datetime
import json
import logging
import threading
import time

from app.plugins.data_store import GlobalDataStore

logger = logging.getLogger('app.logger')

NAMESPACE = 'nodefleet'
RULES_KEY = 'dispatch_rules'          # 时段规则 JSON
MANUAL_KEY = 'dispatch_manual_paused' # 手动暂停的节点 id 列表（优先级最高）
LOCKED_KEY = 'dispatch_rule_locked'   # 上次由规则锁定的集群节点 name 列表

ALL_DAYS = '1111111'                  # 周一..周日
CACHE_TTL = 30.0

_cache = {'ts': 0.0, 'blocked': frozenset()}
_cache_lock = threading.Lock()


def get_store():
    return GlobalDataStore(NAMESPACE)


def _parse_hhmm(value):
    """'09:00' -> 540（分钟）；非法返回 None。"""
    try:
        parts = str(value).split(':')
        if len(parts) != 2:
            return None
        h, m = int(parts[0]), int(parts[1])
        if not (0 <= h <= 23 and 0 <= m <= 59):
            return None
        return h * 60 + m
    except (TypeError, ValueError):
        return None


def normalize_rule(rule):
    """校验并归一化一条规则，非法返回 None。"""
    if not isinstance(rule, dict):
        return None
    start = _parse_hhmm(rule.get('start'))
    end = _parse_hhmm(rule.get('end'))
    if start is None or end is None:
        return None
    days = rule.get('days', ALL_DAYS)
    if not isinstance(days, str) or len(days) != 7 or any(c not in '01' for c in days):
        days = ALL_DAYS
    ids = []
    for value in rule.get('node_ids', []):
        try:
            node_id = int(value)
            if node_id not in ids:
                ids.append(node_id)
        except (TypeError, ValueError):
            continue
    return {
        'id': str(rule.get('id') or ''),
        'name': str(rule.get('name') or '')[:80],
        'mode': 'allow' if rule.get('mode') == 'allow' else 'block',
        'node_ids': ids,
        'start': '%02d:%02d' % (start // 60, start % 60),
        'end': '%02d:%02d' % (end // 60, end % 60),
        'days': days,
        'enabled': bool(rule.get('enabled', True)),
    }


def load_rules():
    """读规则；DB 不可用或数据损坏时按「无规则」处理，绝不影响派发。"""
    try:
        raw = get_store().get_string(RULES_KEY, '')
        if not raw:
            return []
        data = json.loads(raw)
        rules = data.get('rules', []) if isinstance(data, dict) else []
        return [r for r in (normalize_rule(x) for x in rules) if r]
    except Exception as e:
        logger.warning('读取派发规则失败（按无规则处理）：%s', e)
        return []


def save_rules(rules):
    """整体保存规则列表，返回归一化后的规则。"""
    normalized = [r for r in (normalize_rule(x) for x in rules) if r]
    get_store().set_string(
        RULES_KEY, json.dumps({'version': 1, 'rules': normalized}, ensure_ascii=False))
    invalidate_cache()
    return normalized


def load_manual_paused():
    """手动暂停的节点 id 列表；异常时返回空列表。"""
    try:
        raw = get_store().get_string(MANUAL_KEY, '')
        if not raw:
            return []
        data = json.loads(raw)
        if not isinstance(data, list):
            return []
        out = []
        for value in data:
            try:
                node_id = int(value)
                if node_id not in out:
                    out.append(node_id)
            except (TypeError, ValueError):
                continue
        return out
    except Exception as e:
        logger.warning('读取手动暂停列表失败（按空列表处理）：%s', e)
        return []


def set_manual_paused(node_id, paused):
    """手动暂停/恢复一个节点，返回最新列表；保存后立刻失效派发缓存。"""
    try:
        node_id = int(node_id)
    except (TypeError, ValueError):
        return load_manual_paused()
    ids = set(load_manual_paused())
    if paused:
        ids.add(node_id)
    else:
        ids.discard(node_id)
    result = sorted(ids)
    get_store().set_string(MANUAL_KEY, json.dumps(result))
    invalidate_cache()
    return result


def is_rule_active(rule, now=None):
    """
    规则在给定本地时间是否生效。

    days 为 7 位字符串（周一..周日，'1' 表示生效）。
    start == end 视为全天生效；start > end 为跨天时段，
    星期按「开始日」计算（例如周一 22:00-06:00 覆盖周一晚到周二凌晨）。
    """
    if not isinstance(rule, dict) or not rule.get('enabled'):
        return False
    now = now or datetime.datetime.now()
    start = _parse_hhmm(rule.get('start'))
    end = _parse_hhmm(rule.get('end'))
    if start is None or end is None:
        return False
    days = rule.get('days', ALL_DAYS)
    if not isinstance(days, str) or len(days) != 7:
        days = ALL_DAYS
    t = now.hour * 60 + now.minute
    d = now.weekday()  # 0=周一 ... 6=周日
    if start == end:
        return days[d] == '1'
    if start < end:
        return days[d] == '1' and start <= t < end
    # 跨天：当天 start..24:00，加上前一天规则延续到今天 00:00..end
    today_part = days[d] == '1' and t >= start
    prev_part = days[(d - 1) % 7] == '1' and t < end
    return today_part or prev_part


def compute_blocked(rules, now=None, manual=None):
    """
    返回被禁用的 ProcessingNode id 集合。

    时段规则之间 allow 优先于 block；手动暂停（manual）优先级最高，
    不受例外规则影响，保证节点卡片上的「暂停 / 恢复」开关一定生效。
    """
    now = now or datetime.datetime.now()
    blocked, allowed = set(), set()
    for rule in rules or []:
        if not is_rule_active(rule, now):
            continue
        target = allowed if rule.get('mode') == 'allow' else blocked
        target.update(rule.get('node_ids', []))
    return frozenset((blocked - allowed) | set(manual or []))


def get_blocked_node_ids(now=None):
    """派发侧调用：30 秒缓存；异常时返回空集合（不阻断派发）。"""
    try:
        with _cache_lock:
            if now is None and (time.time() - _cache['ts']) < CACHE_TTL:
                return _cache['blocked']
            ids = compute_blocked(load_rules(), now, load_manual_paused())
            if now is None:
                _cache['ts'] = time.time()
                _cache['blocked'] = ids
            return ids
    except Exception as e:
        logger.warning('计算禁用节点失败（按无禁用处理）：%s', e)
        return frozenset()


def invalidate_cache():
    with _cache_lock:
        _cache['ts'] = 0.0
        _cache['blocked'] = frozenset()


def get_blocked_node_keys(now=None):
    """返回被禁节点的 'hostname:port' 集合，供 ClusterODX 按 name 匹配。"""
    ids = get_blocked_node_ids(now)
    if not ids:
        return frozenset()
    try:
        from nodeodm.models import ProcessingNode
        rows = ProcessingNode.objects.filter(pk__in=list(ids)).values_list('hostname', 'port')
        return frozenset('{}:{}'.format(h, p) for h, p in rows)
    except Exception as e:
        logger.warning('查询被禁节点地址失败：%s', e)
        return frozenset()
