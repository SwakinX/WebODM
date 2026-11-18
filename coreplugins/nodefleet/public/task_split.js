/*
 * 按框拆分任务：在上传前的 GPS 预览地图上画多边形，每个多边形生成一个独立任务。
 *
 * 交互与 WebODM 自带的「Set Reconstruction Area」一致：点击加点 → 点击首点（或双击）
 * 闭合 → 拖动顶点微调。
 *
 * 为什么不用 Leaflet.draw：WebODM 用 webpack 打包，window.L 不存在，拿不到 L.polygon。
 * 所以用 SVG 覆盖层自绘，坐标统一走 map.latLngToContainerPoint()，地图缩放/平移时重算。
 *
 * 与后端约定：
 *   1. create(partial:true) → upload → **不 commit**。任务 status=null + partial=true，
 *      WebODM 任务列表会显示原生「Start Processing」，由用户逐个确认后自己点。
 *   2. 多边形的语义是「成果裁剪范围」（写进 boundary）；筛选照片时按它外扩 buffer
 *      判定——照片 GPS 只是相机位置，单张覆盖 50m 见方，不外扩边缘必然缺片。
 *   3. 相邻多边形各自独立筛选，允许照片重复，接边才不会有缝。
 */
(function () {
    'use strict';
    if (window.__nfTaskSplitLoaded) return;
    window.__nfTaskSplitLoaded = true;

    var ITEM_SELECTOR = 'li.project-list-item';
    var BTN_CLASS = 'nf-split-btn';
    var SVG_CLASS = 'nf-split-svg';
    var state = {};
    var seq = 0;
    var M_PER_DEG = 111320;

    /* ---------- React 内部结构 ---------- */
    function fiberOf(el) {
        if (!el) return null;
        var keys = Object.getOwnPropertyNames(el);
        for (var i = 0; i < keys.length; i++) {
            if (keys[i].indexOf('__reactInternalInstance$') === 0 ||
                keys[i].indexOf('__reactFiber$') === 0) return el[keys[i]];
        }
        return null;
    }
    function isProject(sn) {
        return sn && sn.dz && typeof sn.setUploadState === 'function' && sn.state && sn.state.upload;
    }
    function isPreview(sn) {
        return sn && sn.exifData && sn.map && typeof sn.map.on === 'function';
    }
    function isOptionsHolder(sn) {
        return sn && sn.state && Array.isArray(sn.state.options) && sn.state.options.length > 0 &&
               typeof sn.getAvailableOptionsOnly === 'function';
    }
    function findDown(fiber, pred, limit) {
        var stack = [fiber], seen = 0;
        while (stack.length && seen++ < limit) {
            var f = stack.pop();
            if (!f) continue;
            if (f.stateNode && pred(f.stateNode)) return f.stateNode;
            if (f.child) stack.push(f.child);
            if (f.sibling) stack.push(f.sibling);
        }
        return null;
    }
    function contextFor(li) {
        var f = fiberOf(li), hops = 0;
        while (f && !isProject(f.stateNode) && hops++ < 50) f = f.return;
        if (!f || !isProject(f.stateNode)) return null;
        var project = f.stateNode;
        var preview = findDown(f, isPreview, 30000);
        if (!preview) return null;
        var form = findDown(f, isOptionsHolder, 30000);
        return {
            project: project,
            preview: preview,
            projectId: project.state.data && project.state.data.id,
            options: form ? form.state.options : null
        };
    }

    /* ---------- 工具 ---------- */
    function csrf() {
        var m = document.cookie.match(/csrftoken=([^;]+)/);
        if (m) return decodeURIComponent(m[1]);
        var el = document.querySelector('[name=csrfmiddlewaretoken]');
        return el ? el.value : '';
    }
    function apiJson(url, body) {
        return fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-CSRFToken': csrf() },
            body: JSON.stringify(body)
        }).then(function (r) {
            return r.json().catch(function () { return {}; }).then(function (j) {
                if (!r.ok) throw new Error(j.detail || ('HTTP ' + r.status));
                return j;
            });
        });
    }
    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (ch) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
        });
    }
    function host(li) {
        var p = li.querySelector('.map-preview');
        if (p && window.getComputedStyle(p).position === 'static') p.style.position = 'relative';
        return p;
    }
    function hint(li, msg, isErr) {
        var h = host(li);
        if (!h) return;
        var old = h.querySelector('.nf-split-hint');
        if (old && old.parentNode) old.parentNode.removeChild(old);
        var tip = document.createElement('div');
        tip.className = 'nf-split-hint';
        tip.textContent = msg;
        tip.style.cssText = 'position:absolute;right:8px;top:52px;z-index:1520;max-width:420px;' +
            'background:' + (isErr ? '#d9534f' : '#2c3e50') + ';color:#fff;padding:7px 12px;' +
            'border-radius:5px;font-size:12px;line-height:1.5;box-shadow:0 3px 10px rgba(0,0,0,.22);';
        h.appendChild(tip);
        setTimeout(function () { if (tip.parentNode) tip.parentNode.removeChild(tip); }, 8000);
    }

    /* ---------- 多边形几何 ----------
     * 点数组格式：[[lat, lng], ...]，闭合点不重复存储。
     * 距离/面积统一先投影到以首点为原点的局部平面（米），纬度跨度几公里内误差可忽略。
     */
    function project(pts) {
        var lat0 = pts[0][0], lng0 = pts[0][1];
        var kx = M_PER_DEG * Math.cos(lat0 * Math.PI / 180);
        return pts.map(function (p) { return [(p[1] - lng0) * kx, (p[0] - lat0) * M_PER_DEG]; });
    }
    function pointInPoly(lat, lng, pts) {
        var inside = false;
        for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
            var yi = pts[i][0], xi = pts[i][1];
            var yj = pts[j][0], xj = pts[j][1];
            if (((yi > lat) !== (yj > lat)) &&
                (lng < (xj - xi) * (lat - yi) / (yj - yi) + xi)) inside = !inside;
        }
        return inside;
    }
    function segDist(px, py, ax, ay, bx, by) {
        var dx = bx - ax, dy = by - ay;
        var len2 = dx * dx + dy * dy;
        var t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        var cx = ax + t * dx, cy = ay + t * dy;
        return Math.sqrt((px - cx) * (px - cx) + (py - cy) * (py - cy));
    }
    // 点在多边形内，或到边界的距离小于 buffer（米）
    function inPolyBuffered(lat, lng, pts, bufferM) {
        if (pointInPoly(lat, lng, pts)) return true;
        if (!bufferM) return false;
        var lat0 = pts[0][0], lng0 = pts[0][1];
        var kx = M_PER_DEG * Math.cos(lat0 * Math.PI / 180);
        var px = (lng - lng0) * kx, py = (lat - lat0) * M_PER_DEG;
        var proj = project(pts);
        for (var i = 0, j = proj.length - 1; i < proj.length; j = i++) {
            if (segDist(px, py, proj[j][0], proj[j][1], proj[i][0], proj[i][1]) <= bufferM) return true;
        }
        return false;
    }
    function polyAreaKm2(pts) {
        var p = project(pts), a = 0;
        for (var i = 0, j = p.length - 1; i < p.length; j = i++) {
            a += p[j][0] * p[i][1] - p[i][0] * p[j][1];
        }
        return Math.abs(a / 2) / 1e6;
    }
    function polyCenter(pts) {
        var la = 0, ln = 0;
        pts.forEach(function (p) { la += p[0]; ln += p[1]; });
        return [la / pts.length, ln / pts.length];
    }
    function polyToGeoJSON(pts) {
        var ring = pts.map(function (p) { return [p[1], p[0]]; });
        ring.push([pts[0][1], pts[0][0]]);
        return { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [ring] } };
    }

    /* ---------- 状态 ---------- */
    function st(li) {
        var key = li.getAttribute('data-nf-split-key');
        if (!key) { key = 's' + (++seq); li.setAttribute('data-nf-split-key', key); }
        if (!state[key]) state[key] = { polys: [], drawing: false, buffer: 80, mapBound: false };
        return state[key];
    }

    /* ---------- 渲染（SVG） ---------- */
    function ensureSvg(mapEl) {
        var svg = mapEl.querySelector('.' + SVG_CLASS);
        if (!svg) {
            svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('class', SVG_CLASS);
            svg.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:100%;' +
                'pointer-events:none;z-index:1050;';
            mapEl.appendChild(svg);
        }
        return svg;
    }

    function renderPolys(li, previewEl) {
        var c = contextFor(li);
        if (!c) return;
        var mapEl = previewEl.querySelector('.leaflet-container');
        if (!mapEl) return;
        var map = c.preview.map;
        var s = st(li);
        var svg = ensureSvg(mapEl);
        while (svg.firstChild) svg.removeChild(svg.firstChild);

        // 旧的 DOM 标签
        Array.prototype.slice.call(mapEl.querySelectorAll('.nf-split-tag')).forEach(function (n) {
            n.parentNode.removeChild(n);
        });

        s.polys.forEach(function (poly) {
            var pts = poly.pts.map(function (p) { return map.latLngToContainerPoint([p[0], p[1]]); });
            if (pts.length < 3) return;
            var d = pts.map(function (p, i) { return (i ? 'L' : 'M') + p.x + ',' + p.y; }).join(' ') + ' Z';

            var path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', d);
            path.setAttribute('fill', 'rgba(51,122,183,.10)');
            path.setAttribute('stroke', '#337ab7');
            path.setAttribute('stroke-width', '2');
            svg.appendChild(path);

            // 标签
            var first = pts[0];
            var tag = document.createElement('div');
            tag.className = 'nf-split-tag';
            tag.style.cssText = 'position:absolute;left:' + (first.x - 2) + 'px;top:' + (first.y - 26) + 'px;' +
                'background:#337ab7;color:#fff;font-size:12px;' +
                'padding:2px 8px;border-radius:3px;white-space:nowrap;cursor:pointer;z-index:1060;' +
                'pointer-events:auto;';
            tag.textContent = poly.name + ' · ' + countIn(li, poly) + ' 张';
            tag.title = '点击改名 · 右键删除后重画';
            tag.addEventListener('click', function (e) {
                e.preventDefault(); e.stopPropagation();
                var v = prompt('范围名称', poly.name);
                if (v == null) return;
                v = v.trim();
                if (v) { poly.name = v.slice(0, 40); renderPolys(li, previewEl); }
            });
            tag.addEventListener('contextmenu', function (e) {
                e.preventDefault(); e.stopPropagation();
                if (!confirm('删除范围「' + poly.name + '」？删除后可重新画')) return;
                s.polys = s.polys.filter(function (p) { return p !== poly; });
                renderPolys(li, previewEl);
            });
            mapEl.appendChild(tag);
        });

        var btnEl = li.querySelector('.' + BTN_CLASS);
        if (btnEl) {
            if (s.drawing) {
                btnEl.innerHTML = '<i class="fa fa-check"></i> 完成画框（' + s.polys.length + '）';
                btnEl.classList.add('active');
            } else {
                btnEl.innerHTML = '<i class="fa fa-object-ungroup"></i> ' +
                    (s.polys.length ? '预览拆分（' + s.polys.length + '）' : '按框分任务');
                btnEl.classList.remove('active');
            }
        }
    }

    function countIn(li, poly) {
        var c = contextFor(li);
        if (!c || !c.preview.exifData) return 0;
        var pad = st(li).buffer || 80;
        var n = 0;
        c.preview.exifData.forEach(function (ed) {
            if (!ed.gps) return;
            if (inPolyBuffered(ed.gps.latitude, ed.gps.longitude, poly.pts, pad)) n++;
        });
        return n;
    }

    /* ---------- 绘制交互：点击加点 → 闭合 ---------- */
    /* ---------- 绘制：复用 WebODM 自带的裁剪工具 ----------
     * CropButton.toggleCrop() 就是原生绘制（点击加点、双击闭合、橡皮筋实时跟随鼠标），
     * 画完自动 confirmPolygon()，多边形挂在 cropButton.polygon 上。
     * 我们只做两件事：轮询把新多边形读成坐标存下来，然后清掉 Leaflet 图层，
     * 避免和我们画的只读轮廓叠在一起。绘制与编辑体验完全等同于 WebODM 原生。
     */
    function enterDraw(li, previewEl) {
        var c = contextFor(li);
        if (!c) { hint(li, '无法定位地图，请刷新页面重试', true); return; }
        var cb = c.preview.cropButton;
        if (!cb || typeof cb.toggleCrop !== 'function') {
            hint(li, '未找到地图上的裁剪工具，无法进入绘制', true);
            return;
        }
        var s = st(li);
        if (s.drawing) return;

        /* 画框期间把照片点位撤下来：
         * CropButton 靠一个铺满地图的透明 captureMarker 接收 click/mousemove，
         * 而照片点由 leaflet-markers-canvas 画在另一个图层里。两者叠在一起时，
         * 鼠标落在点位区域会被 canvas 截走——点击弹出照片气泡（点到节点）、
         * mousemove 也传不到 captureMarker（线框不跟手）。
         */
        var mp = c.preview;
        s.hideImages = false;
        if (mp.imagesGroup && mp.map.hasLayer && mp.map.hasLayer(mp.imagesGroup)) {
            mp.map.removeLayer(mp.imagesGroup);
            s.hideImages = true;
        }

        if (!cb.state || !cb.state.cropping) cb.toggleCrop();
        s.drawing = true;
        s.lastPoly = cb.polygon || null;

        s.poll = setInterval(function () {
            var poly = cb.polygon;
            if (!poly || poly === s.lastPoly) return;
            s.lastPoly = poly;
            var rings = poly.getLatLngs && poly.getLatLngs();
            var ring = rings && rings[0] ? rings[0] : [];
            if (ring.length < 3) return;
            s.polys.push({
                name: 'T' + (s.polys.length + 1),
                pts: ring.map(function (ll) { return [ll.lat, ll.lng]; })
            });
            try { cb.deletePolygon({ triggerEvents: false }); } catch (e) {}
            s.lastPoly = null;
            renderPolys(li, previewEl);
            var last = s.polys[s.polys.length - 1];
            hint(li, '已记录 ' + last.name + '（' + last.pts.length + ' 个顶点），继续画下一个；点「完成画框」结束', false);
            // 原生工具画完会自己退出，这里重新进入，省得每次都要手动点裁剪按钮
            if (s.drawing) {
                setTimeout(function () {
                    if (s.drawing && cb.state && !cb.state.cropping) {
                        try { cb.toggleCrop(); } catch (e) {}
                    }
                }, 160);
            }
        }, 250);

        var btnEl = li.querySelector('.' + BTN_CLASS);
        if (btnEl) {
            btnEl.classList.add('active');
            btnEl.innerHTML = '<i class="fa fa-check"></i> 完成画框（' + s.polys.length + '）';
        }

        // ESC 同时退出原生的点和闭合、以及我们的分框模式（否则点位会一直隐藏）
        s.onKey = function (e) {
            if (e.key === 'Escape' || e.keyCode === 27) {
                document.removeEventListener('keydown', s.onKey);
                s.onKey = null;
                exitDraw(li, previewEl);
            }
        };
        document.addEventListener('keydown', s.onKey);
    }

    function exitDraw(li, previewEl) {
        var s = st(li);
        s.drawing = false;
        if (s.poll) { clearInterval(s.poll); s.poll = null; }
        if (s.onKey) { document.removeEventListener('keydown', s.onKey); s.onKey = null; }
        var c = contextFor(li);
        var cb = c && c.preview && c.preview.cropButton;
        if (cb && cb.state && cb.state.cropping) {
            try { cb.toggleCrop(); } catch (e) {}
        }
        // 恢复画框期间撤下的照片点位
        if (s.hideImages && c && c.preview && c.preview.imagesGroup) {
            try { c.preview.map.addLayer(c.preview.imagesGroup); } catch (e) {}
            s.hideImages = false;
        }
        renderPolys(li, previewEl);
    }

    /* ---------- 预览表 ---------- */
    function buildPlan(li) {
        var c = contextFor(li);
        var s = st(li);
        if (!c || !c.preview.exifData) return null;
        var exif = c.preview.exifData.filter(function (ed) { return ed.gps; });
        var pad = s.buffer || 80;
        var plan = [], hitCount = {}, outside = 0;

        s.polys.forEach(function (poly) {
            var files = [];
            exif.forEach(function (ed) {
                if (inPolyBuffered(ed.gps.latitude, ed.gps.longitude, poly.pts, pad)) {
                    files.push(ed.image);
                    hitCount[ed.image.name] = (hitCount[ed.image.name] || 0) + 1;
                }
            });
            plan.push({ poly: poly, files: files, count: files.length,
                        area: polyAreaKm2(poly.pts), center: polyCenter(poly.pts) });
        });

        exif.forEach(function (ed) {
            var hit = false;
            for (var i = 0; i < plan.length; i++) {
                if (inPolyBuffered(ed.gps.latitude, ed.gps.longitude, plan[i].poly.pts, pad)) { hit = true; break; }
            }
            if (!hit) outside++;
        });

        var shared = 0;
        for (var k in hitCount) if (hitCount[k] > 1) shared++;

        return { items: plan, outside: outside, shared: shared, pad: pad, total: exif.length };
    }

    function showPreview(li, previewEl) {
        var s = st(li);
        if (!s.polys.length) { hint(li, '请先画至少一个范围', true); return; }
        var plan = buildPlan(li);
        if (!plan) { hint(li, '无法读取照片坐标', true); return; }
        var cNow = contextFor(li);
        var optNote = (cNow && cNow.options && cNow.options.length)
            ? '参数继承当前任务选项（' + cNow.options.length + ' 项）'
            : '<span style="color:#d9534f">未读取到任务参数，拆分前请先点「编辑」展开选项面板</span>';

        var old = host(li).querySelector('.nf-split-panel');
        if (old) old.parentNode.removeChild(old);

        var MIN = 20;
        var rows = plan.items.map(function (it) {
            var lat = it.center[0].toFixed(5), lng = it.center[1].toFixed(5);
            var warn = it.count < MIN ? '<span style="color:#d9534f">不足 ' + MIN + ' 张，将跳过</span>' : '';
            return '<tr' + (it.count < MIN ? ' style="background:#fdf2f2"' : '') + '>' +
                '<td>' + esc(it.poly.name) + '</td>' +
                '<td style="text-align:right">' + it.count + '</td>' +
                '<td style="text-align:right">' + it.area.toFixed(2) + '</td>' +
                '<td>' + lat + ', ' + lng + '</td>' +
                '<td>' + warn + '</td></tr>';
        }).join('');
        var totalOut = plan.items.reduce(function (a, b) { return a + b.count; }, 0);

        var panel = document.createElement('div');
        panel.className = 'nf-split-panel';
        panel.style.cssText = 'position:absolute;left:8px;right:8px;top:40px;bottom:8px;z-index:1600;' +
            'background:#fff;border-radius:6px;box-shadow:0 6px 24px rgba(0,0,0,.25);' +
            'display:flex;flex-direction:column;overflow:hidden;font-size:13px;';
        panel.innerHTML =
            '<div style="padding:10px 14px;background:#2c3e50;color:#fff;display:flex;' +
                'justify-content:space-between;align-items:center;">' +
                '<b>拆分预览（尚未创建任务）</b>' +
                '<button type="button" class="nf-split-close" style="background:none;border:none;' +
                'color:#fff;font-size:20px;line-height:1;cursor:pointer;">×</button></div>' +
            '<div style="padding:10px 14px;overflow:auto;flex:1;">' +
                '<div style="color:#8a949e;margin-bottom:8px;font-size:12px;">' +
                    '范围本身写进 boundary 作为成果裁剪界；照片按外扩 ' + plan.pad + ' m 判定。' +
                    '相邻范围各自独立筛选，重叠照片会同时进入多个任务。<br>' + optNote + '</div>' +
                '<table class="table table-condensed" style="margin-bottom:8px;">' +
                '<thead><tr style="background:#f7f9fb;color:#8a949e;font-weight:500;">' +
                    '<th>任务名</th><th style="text-align:right">照片数</th>' +
                    '<th style="text-align:right">面积 km²</th><th>中心坐标</th><th>提示</th>' +
                '</tr></thead><tbody>' + rows + '</tbody></table>' +
                '<div style="color:#55606b;font-size:12px;line-height:1.8;">' +
                    '合计 ' + totalOut + ' 张（含重复）· 原始照片 ' + plan.total + ' 张<br>' +
                    '被多个范围同时选中 ' + plan.shared + ' 张 · 不在任何范围内 ' + plan.outside + ' 张' +
                '</div></div>' +
            '<div style="padding:10px 14px;border-top:1px solid #eef1f4;display:flex;gap:8px;justify-content:flex-end;">' +
                '<label style="margin-right:auto;font-size:12px;color:#55606b;font-weight:400;">' +
                    '外扩缓冲 <input type="number" class="nf-split-buffer" value="' + plan.pad + '" ' +
                    'min="0" max="500" step="10" style="width:70px;padding:2px 6px;"> m</label>' +
                '<button type="button" class="btn btn-default btn-sm nf-split-cancel">返回画框</button>' +
                '<button type="button" class="btn btn-primary btn-sm nf-split-go">开始拆分</button>' +
            '</div>';

        host(li).appendChild(panel);
        panel.querySelector('.nf-split-close').addEventListener('click', function () { panel.parentNode.removeChild(panel); });
        panel.querySelector('.nf-split-cancel').addEventListener('click', function () { panel.parentNode.removeChild(panel); });
        panel.querySelector('.nf-split-buffer').addEventListener('change', function () {
            var v = parseInt(this.value, 10);
            s.buffer = (isNaN(v) || v < 0) ? 0 : v;
            panel.parentNode.removeChild(panel);
            showPreview(li, previewEl);
        });
        panel.querySelector('.nf-split-go').addEventListener('click', function () {
            var b = this;
            b.disabled = true; b.textContent = '拆分中…';
            executeSplit(li, previewEl, plan, panel).then(function (n) {
                panel.parentNode.removeChild(panel);
                hint(li, '已创建 ' + n + ' 个任务，请到任务列表逐个点「Start Processing」', false);
            }).catch(function (e) {
                b.disabled = false; b.textContent = '开始拆分';
                hint(li, '拆分失败：' + e.message, true);
            });
        });
    }

    /* ---------- 拆分执行 ---------- */
    function baseOptions(c, poly) {
        var out = [];
        if (c.options) {
            c.options.forEach(function (o) {
                if (o.name === 'boundary' || o.name === 'crop') return;
                out.push({ name: o.name, value: o.value });
            });
        }
        out.push({ name: 'crop', value: '0' });
        out.push({ name: 'boundary', value: JSON.stringify(polyToGeoJSON(poly.pts)) });
        return out;
    }

    function uploadBatch(projectId, taskId, files, onProgress) {
        var CHUNK = 5;
        var i = 0;
        function step() {
            if (i >= files.length) return Promise.resolve();
            var batch = files.slice(i, i + CHUNK);
            i += batch.length;
            var fd = new FormData();
            batch.forEach(function (f) { fd.append('images', f, f.name); });
            return fetch('/api/projects/' + projectId + '/tasks/' + taskId + '/upload/', {
                method: 'POST',
                headers: { 'X-CSRFToken': csrf() },
                body: fd
            }).then(function (r) {
                if (!r.ok) throw new Error('上传失败 HTTP ' + r.status);
                onProgress(i, files.length);
                return step();
            });
        }
        return step();
    }

    function executeSplit(li, previewEl, plan, panel) {
        var c = contextFor(li);
        if (!c || !c.projectId) return Promise.reject(new Error('无法确定项目'));
        if (!c.options || !c.options.length) {
            return Promise.reject(new Error('请先展开任务选项（点「编辑」）确认参数后再拆分'));
        }
        var MIN = 20;
        var items = plan.items.filter(function (it) { return it.count >= MIN; });
        if (!items.length) return Promise.reject(new Error('所有范围的照片都不足 ' + MIN + ' 张'));

        var progress = document.createElement('div');
        progress.style.cssText = 'padding:6px 14px;font-size:12px;color:#8a949e;border-top:1px solid #eef1f4;';
        progress.textContent = '准备中…';
        panel.appendChild(progress);

        var done = 0;
        function next() {
            if (done >= items.length) return Promise.resolve(items.length);
            var it = items[done];
            progress.textContent = '正在创建 ' + it.poly.name + '（' + (done + 1) + '/' + items.length + '）…';
            return apiJson('/api/projects/' + c.projectId + '/tasks/', {
                name: it.poly.name,
                options: baseOptions(c, it.poly),
                partial: true
            }).then(function (task) {
                if (!task || !task.id) throw new Error('创建任务失败');
                return uploadBatch(c.projectId, task.id, it.files, function (n, total) {
                    progress.textContent = it.poly.name + ' 上传中 ' + n + '/' + total;
                }).then(function () { done++; return next(); });
            });
        }
        return next().then(function (n) {
            try {
                if (c.project.dz && typeof c.project.dz.removeAllFiles === 'function') c.project.dz.removeAllFiles(true);
                if (typeof c.project.setUploadState === 'function') c.project.setUploadState({ uploading: false, editing: false });
            } catch (e) { }
            setTimeout(function () { location.reload(); }, 1600);
            return n;
        });
    }

    /* ---------- 入口 ---------- */
    function attach(li) {
        var previewEl = li.querySelector('.map-preview');
        if (!previewEl || li.querySelector('.' + BTN_CLASS)) return;
        var c = contextFor(li);
        if (!c) return;
        var mapEl = previewEl.querySelector('.leaflet-container');
        if (!mapEl) return;

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-default btn-sm ' + BTN_CLASS;
        // 右下角：右上是图层切换控件，左上下载按钮，左下是裁剪/全屏控件，只有这里空着
        btn.style.cssText = 'position:absolute;right:8px;bottom:24px;z-index:1120;pointer-events:auto;';
        btn.innerHTML = '<i class="fa fa-object-ungroup"></i> 按框分任务';
        btn.title = '画多个范围，每个范围生成一个独立任务（不自动开始）';

        // 按钮在地图容器内，拦下 mousedown 避免拖动地图 / 触发 Leaflet 的 click
        btn.addEventListener('mousedown', function (e) { e.stopPropagation(); });
        btn.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            var s = st(li);
            if (s.drawing) {
                exitDraw(li, previewEl);
                if (s.polys.length) showPreview(li, previewEl);
                return;
            }
            if (!s.polys.length) { enterDraw(li, previewEl); return; }
            showPreview(li, previewEl);
        });
        mapEl.appendChild(btn);

        var bound = st(li);
        if (!bound.mapBound) {
            bound.mapBound = true;
            c.preview.map.on('move zoom', function () { renderPolys(li, previewEl); });
        }
    }

    function scan() {
        var items = document.querySelectorAll(ITEM_SELECTOR);
        for (var i = 0; i < items.length; i++) attach(items[i]);
    }
    function start() {
        scan();
        if (typeof MutationObserver !== 'undefined' && document.body) {
            var scheduled = false;
            var mo = new MutationObserver(function () {
                if (scheduled) return;
                scheduled = true;
                setTimeout(function () { scheduled = false; scan(); }, 300);
            });
            mo.observe(document.body, { childList: true, subtree: true });
        }
        setInterval(scan, 3000);
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
