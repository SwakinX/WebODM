/*
 * 航线预览剔除照片：在上传前的 GPS 预览地图上剔除混入的其它项目照片。
 *
 * - 单张：点开照片点位气泡后出现「剔除这张照片」
 * - 批量：点「框选剔除」，在地图上拖一个矩形，剔除框内所有照片
 *
 * 剔除必须同时更新三处，否则任务无法 commit：
 *   1. Dropzone 队列（dz.removeFile）—— 决定实际上传哪些文件
 *   2. ProjectListItem 的 state.upload（files/totalCount/totalBytes）——
 *      checkQueueCompleted 用 totalCount 判断上传是否完成
 *   3. MapPreview 的 exifData / Leaflet 图层 —— 让地图点位与航线同步消失
 *
 * 不改前端 bundle：通过 React fiber 定位已挂载的组件实例（React 16 的
 * __reactInternalInstance$ / 新版 __reactFiber$ 都兼容），找不到实例时
 * 只提示、不做任何改动。
 */
(function () {
    'use strict';

    var ITEM_SELECTOR = 'li.project-list-item';
    var boundMaps = [];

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
        var f = fiberOf(li);
        var hops = 0;
        while (f && !isProject(f.stateNode) && hops++ < 50) f = f.return;
        if (!f || !isProject(f.stateNode)) return null;
        var preview = findDown(f, isPreview, 30000);
        return preview ? { project: f.stateNode, preview: preview } : null;
    }

    function showHint(li, msg) {
        var host = li.querySelector('.map-preview') || li;
        var old = host.querySelector('.nf-exclude-hint');
        if (old && old.parentNode) old.parentNode.removeChild(old);
        var hint = document.createElement('div');
        hint.className = 'nf-exclude-hint';
        hint.textContent = msg;
        hint.style.cssText = 'position:absolute;top:8px;left:50%;transform:translateX(-50%);' +
            'z-index:1100;background:#fff;padding:5px 12px;border-radius:4px;' +
            'box-shadow:0 1px 5px rgba(0,0,0,.25);font-size:12px;color:#18bc9c;white-space:nowrap;';
        if (host.style.position !== 'absolute' && host.style.position !== 'relative') {
            host.style.position = 'relative';
        }
        host.appendChild(hint);
        setTimeout(function () {
            if (hint.parentNode) hint.parentNode.removeChild(hint);
        }, 4000);
    }

    function fileFromLayer(mp, layer) {
        var exif = mp.exifData || [], i, ed;
        var ll = layer && layer.getLatLng ? layer.getLatLng() : null;
        if (ll) {
            for (i = 0; i < exif.length; i++) {
                ed = exif[i];
                if (ed.gps && Math.abs(ed.gps.latitude - ll.lat) < 1e-8 &&
                    Math.abs(ed.gps.longitude - ll.lng) < 1e-8) return ed.image;
            }
        }
        var name = layer && layer.feature && layer.feature.properties ?
                   layer.feature.properties.Filename : null;
        if (name) {
            for (i = 0; i < exif.length; i++) {
                if (exif[i].image && exif[i].image.name === name) return exif[i].image;
            }
        }
        return null;
    }

    function redrawPath(mp) {
        var old = mp.capturePath;
        if (!old) return;
        var Ctor = old.constructor;
        try { mp.map.removeLayer(old); } catch (e) {}
        mp.capturePath = null;
        if (!mp.hasTimestamp || !mp.exifData || !mp.exifData.length) return;
        try {
            var coords = mp.exifData.map(function (ed) {
                return [ed.gps.latitude, ed.gps.longitude];
            });
            mp.capturePath = new Ctor(coords, { color: '#4b96f3', weight: 3 });
            mp.capturePath.addTo(mp.map);
        } catch (e) { mp.capturePath = null; }
    }

    function exclude(li, ctx, files) {
        var proj = ctx.project, mp = ctx.preview;
        var removed = [], i;
        for (i = 0; i < files.length; i++) if (files[i]) removed.push(files[i]);
        if (!removed.length) return 0;

        for (i = 0; i < removed.length; i++) {
            try { proj.dz.removeFile(removed[i]); } catch (e) {}
        }

        var up = proj.state.upload;
        var keep = (up.files || []).filter(function (f) { return removed.indexOf(f) < 0; });
        var totalBytes = 0;
        for (i = 0; i < keep.length; i++) totalBytes += (keep[i].size || 0);
        proj.setUploadState({ files: keep, totalCount: keep.length, totalBytes: totalBytes });

        var removedExif = (mp.exifData || []).filter(function (ed) {
            return removed.indexOf(ed.image) >= 0;
        });
        mp.exifData = (mp.exifData || []).filter(function (ed) {
            return removed.indexOf(ed.image) < 0;
        });

        if (mp.imagesGroup && typeof mp.imagesGroup.eachLayer === 'function') {
            var layers = [];
            // 每个被剔除的照片只消费一个同坐标点位，避免定点连拍时
            // 一次移除多个 marker 导致地图显示与 exifData 不一致
            var pending = removedExif.map(function (ed) { return ed.gps; });
            mp.imagesGroup.eachLayer(function (layer) {
                var ll = layer.getLatLng && layer.getLatLng();
                if (!ll || !pending.length) return;
                for (var j = 0; j < pending.length; j++) {
                    var g = pending[j];
                    if (g && Math.abs(g.latitude - ll.lat) < 1e-8 &&
                        Math.abs(g.longitude - ll.lng) < 1e-8) {
                        layers.push(layer);
                        pending.splice(j, 1);
                        break;
                    }
                }
            });
            for (i = 0; i < layers.length; i++) {
                try { mp.imagesGroup.removeLayer(layers[i]); }
                catch (e) { try { mp.map.removeLayer(layers[i]); } catch (e2) {} }
            }
        }

        redrawPath(mp);
        try {
            if (mp.props && typeof mp.props.onImagesBboxChanged === 'function' &&
                typeof mp.computeBbox === 'function') {
                mp.props.onImagesBboxChanged(mp.computeBbox(mp.exifData));
            }
        } catch (e) {}

        showHint(li, '已剔除 ' + removed.length + ' 张照片，剩余 ' + keep.length + ' 个文件');
        return removed.length;
    }

    function bindPopup(li, mp) {
        if (boundMaps.indexOf(mp.map) >= 0) return;
        boundMaps.push(mp.map);
        mp.map.on('popupopen', function (e) {
            var popup = e.popup;
            var el = popup && popup.getElement ? popup.getElement() : null;
            var content = el ? el.querySelector('.leaflet-popup-content') : null;
            if (!content || content.querySelector('.nf-exclude-one')) return;

            var btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn btn-danger btn-xs nf-exclude-one';
            btn.textContent = '剔除这张照片';
            btn.style.marginTop = '6px';
            btn.addEventListener('click', function (ev) {
                ev.preventDefault();
                ev.stopPropagation();
                var ctx = contextFor(li);
                if (!ctx) { showHint(li, '无法定位上传状态，请刷新页面后重试'); return; }
                var file = fileFromLayer(ctx.preview, popup._source);
                if (!file) { showHint(li, '找不到对应照片，请重新点开点位'); return; }
                exclude(li, ctx, [file]);
                try { ctx.preview.map.closePopup(); } catch (err) {}
            });
            content.appendChild(document.createElement('br'));
            content.appendChild(btn);
        });
    }

    function startBox(li, previewEl, btn) {
        var mapEl = previewEl.querySelector('.leaflet-container');
        if (!mapEl) return;
        var overlay = document.createElement('div');
        overlay.className = 'nf-exclude-overlay';
        overlay.style.cssText = 'position:absolute;top:0;left:0;right:0;bottom:0;' +
                                'z-index:1000;cursor:crosshair;';
        var box = document.createElement('div');
        box.style.cssText = 'position:absolute;border:2px dashed #e74c3c;' +
                            'background:rgba(231,76,60,.12);display:none;pointer-events:none;';
        overlay.appendChild(box);
        var tip = document.createElement('div');
        tip.textContent = '拖拽框选要剔除的照片 · 按 ESC 取消';
        tip.style.cssText = 'position:absolute;top:8px;left:50%;transform:translateX(-50%);' +
            'background:rgba(0,0,0,.62);color:#fff;padding:4px 10px;border-radius:3px;' +
            'font-size:12px;white-space:nowrap;pointer-events:none;';
        overlay.appendChild(tip);
        mapEl.appendChild(overlay);
        btn.className = btn.className.replace(/\s*active\s*/, ' ') + ' active';
        btn.title = '拖拽选择矩形；再次点击可退出框选模式';

        var sx = 0, sy = 0, dragging = false;

        function onKey(e) {
            if (e.key === 'Escape' || e.keyCode === 27) stop();
        }
        document.addEventListener('keydown', onKey);

        function local(e) {
            var r = overlay.getBoundingClientRect();
            return { x: e.clientX - r.left, y: e.clientY - r.top };
        }
        function stop(ev) {
            if (ev) { ev.preventDefault(); ev.stopPropagation(); }
            document.removeEventListener('keydown', onKey);
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            btn.className = btn.className.replace(/\s*active\s*/, ' ');
            btn.title = '在地图上拖一个矩形，剔除框内所有照片';
            previewEl._nfBoxActive = false;
            previewEl._nfStopBox = null;
        }
        function down(e) {
            e.preventDefault(); e.stopPropagation();
            var p = local(e);
            sx = p.x; sy = p.y; dragging = true;
            box.style.display = 'block';
            box.style.left = sx + 'px'; box.style.top = sy + 'px';
            box.style.width = '0px'; box.style.height = '0px';
        }
        function move(e) {
            if (!dragging) return;
            e.preventDefault(); e.stopPropagation();
            var p = local(e);
            box.style.left = Math.min(sx, p.x) + 'px';
            box.style.top = Math.min(sy, p.y) + 'px';
            box.style.width = Math.abs(p.x - sx) + 'px';
            box.style.height = Math.abs(p.y - sy) + 'px';
        }
        function up(e) {
            if (!dragging) return;
            e.preventDefault(); e.stopPropagation();
            dragging = false;
            var p = local(e);
            var x1 = Math.min(sx, p.x), x2 = Math.max(sx, p.x);
            var y1 = Math.min(sy, p.y), y2 = Math.max(sy, p.y);
            stop();
            if (x2 - x1 < 6 || y2 - y1 < 6) return;

            var ctx = contextFor(li);
            if (!ctx) { showHint(li, '无法定位上传状态，请刷新页面后重试'); return; }
            var mp = ctx.preview;
            var hits = [];
            (mp.exifData || []).forEach(function (ed) {
                if (!ed.gps) return;
                var pt = mp.map.latLngToContainerPoint([ed.gps.latitude, ed.gps.longitude]);
                if (pt.x >= x1 && pt.x <= x2 && pt.y >= y1 && pt.y <= y2) hits.push(ed.image);
            });
            if (!hits.length) { showHint(li, '框选范围内没有照片'); return; }
            exclude(li, ctx, hits);
        }

        overlay.addEventListener('mousedown', down);
        overlay.addEventListener('mousemove', move);
        overlay.addEventListener('mouseup', up);
        overlay.addEventListener('mouseleave', function (e) { if (dragging) up(e); });
        previewEl._nfBoxActive = true;
        previewEl._nfStopBox = stop;
    }

    function ensureControl(li, previewEl) {
        if (previewEl.querySelector('.nf-exclude-control')) {
            var ctx = contextFor(li);
            if (ctx) bindPopup(li, ctx.preview);
            return;
        }
        var ctrl = document.createElement('div');
        ctrl.className = 'nf-exclude-control';
        ctrl.style.cssText = 'position:absolute;top:8px;right:50px;z-index:900;';
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-warning btn-sm nf-exclude-box-btn';
        btn.innerHTML = '<i class="fa fa-object-group"></i> 框选剔除';
        btn.title = '在地图上拖一个矩形，剔除框内所有照片';
        btn.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            if (previewEl._nfBoxActive && previewEl._nfStopBox) {
                previewEl._nfStopBox();
                return;
            }
            var ctx = contextFor(li);
            if (!ctx) { showHint(li, '无法定位上传状态，请刷新页面后重试'); return; }
            bindPopup(li, ctx.preview);
            startBox(li, previewEl, btn);
        });
        ctrl.appendChild(btn);
        if (previewEl.style.position !== 'absolute' && previewEl.style.position !== 'relative') {
            previewEl.style.position = 'relative';
        }
        previewEl.appendChild(ctrl);

        // 控件首次出现时立刻绑定 popup，避免用户直接点照片气泡却没有剔除按钮；
        // 定时 scan 会在组件晚挂载时再次补绑。
        var initialCtx = contextFor(li);
        if (initialCtx) bindPopup(li, initialCtx.preview);
    }

    function scan() {
        var items = document.querySelectorAll(ITEM_SELECTOR);
        for (var i = 0; i < items.length; i++) {
            var li = items[i];
            var previewEl = li.querySelector('.map-preview');
            if (!previewEl) continue;
            ensureControl(li, previewEl);
        }
    }

    function start() {
        scan();
        if (typeof MutationObserver !== 'undefined' && document.body) {
            var mo = new MutationObserver(function () { scan(); });
            mo.observe(document.body, { childList: true, subtree: true });
        }
        setInterval(scan, 2000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
