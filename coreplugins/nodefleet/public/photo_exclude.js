/*
 * 航线预览剔除照片：在上传前的 GPS 预览地图里挑出混入的其它项目照片。
 *
 * 两段式，避免误删：
 *   1. 选中：点照片气泡里的「选中这张照片」，或点「框选选择」拖矩形批量选中；
 *      再次选择同一批即取消选中，选中点位变红。
 *   2. 确认：点「确认删除 (N)」才真正剔除，一次更新界面，不需要手动刷新。
 *
 * 剔除必须同时更新三处，否则任务无法 commit：
 *   1. Dropzone 队列（dz.removeFile）—— 决定实际上传哪些文件
 *   2. ProjectListItem 的 state.upload（files/totalCount/totalBytes）——
 *      checkQueueCompleted 用 totalCount 判断上传是否完成
 *   3. MapPreview 的 exifData / Leaflet 图层 —— 让地图点位与航线同步消失
 *
 * 框选覆盖层挂在 .map-preview 上（不是 .leaflet-container 的子元素），
 * 这样 mousedown 不会冒泡到 Leaflet，拖拽时地图不会跟着平移。
 *
 * 不改前端 bundle：通过 React fiber 定位已挂载的组件实例（React 16 的
 * __reactInternalInstance$ / 新版 __reactFiber$ 都兼容），找不到实例时
 * 只提示、不做任何改动。
 */
(function () {
    'use strict';

    var ITEM_SELECTOR = 'li.project-list-item';
    var boundMaps = [];
    var SELECTED_STYLE = { color: '#e74c3c', fillColor: '#e74c3c' };
    var NORMAL_STYLE = { color: '#fcfcff', fillColor: '#4b96f3' };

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
        hint.style.cssText = 'position:absolute;top:44px;left:50%;transform:translateX(-50%);' +
            'z-index:1200;background:#fff;padding:5px 12px;border-radius:4px;' +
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

    function layerForFile(mp, file, selected) {
        var ed = null, i;
        for (i = 0; i < (mp.exifData || []).length; i++) {
            if (mp.exifData[i].image === file) { ed = mp.exifData[i]; break; }
        }
        if (!ed || !ed.gps || !mp.imagesGroup || typeof mp.imagesGroup.eachLayer !== 'function') return null;
        var taken = [];
        for (i = 0; i < selected.length; i++) if (selected[i].layer) taken.push(selected[i].layer);
        var found = null;
        mp.imagesGroup.eachLayer(function (layer) {
            if (found || taken.indexOf(layer) >= 0) return;
            var ll = layer.getLatLng && layer.getLatLng();
            if (ll && Math.abs(ed.gps.latitude - ll.lat) < 1e-8 &&
                Math.abs(ed.gps.longitude - ll.lng) < 1e-8) found = layer;
        });
        return found;
    }

    function paint(layer, selected) {
        if (layer && typeof layer.setStyle === 'function') {
            try { layer.setStyle(selected ? SELECTED_STYLE : NORMAL_STYLE); } catch (e) {}
        }
    }

    function getSelected(previewEl) {
        if (!previewEl._nfSelected) previewEl._nfSelected = [];
        return previewEl._nfSelected;
    }

    function findSel(previewEl, file) {
        var s = getSelected(previewEl);
        for (var i = 0; i < s.length; i++) if (s[i].file === file) return s[i];
        return null;
    }

    function selectFile(previewEl, ctx, file) {
        if (findSel(previewEl, file)) return false;
        var layer = layerForFile(ctx.preview, file, getSelected(previewEl));
        getSelected(previewEl).push({ file: file, layer: layer });
        paint(layer, true);
        return true;
    }

    function deselectFile(previewEl, file) {
        var s = getSelected(previewEl);
        for (var i = 0; i < s.length; i++) {
            if (s[i].file === file) {
                paint(s[i].layer, false);
                s.splice(i, 1);
                return true;
            }
        }
        return false;
    }

    function toggleFiles(li, previewEl, ctx, files) {
        var allSelected = files.length > 0, i;
        for (i = 0; i < files.length; i++) {
            if (!findSel(previewEl, files[i])) { allSelected = false; break; }
        }
        var added = 0, removed = 0;
        for (i = 0; i < files.length; i++) {
            if (allSelected) {
                if (deselectFile(previewEl, files[i])) removed++;
            } else {
                if (selectFile(previewEl, ctx, files[i])) added++;
            }
        }
        return { added: added, removed: removed };
    }

    function clearSelection(li, previewEl, quiet) {
        var s = getSelected(previewEl), i;
        for (i = 0; i < s.length; i++) paint(s[i].layer, false);
        previewEl._nfSelected = [];
        updateToolbar(previewEl);
        if (!quiet) showHint(li, '已清空选择');
    }

    function updateToolbar(previewEl) {
        var n = getSelected(previewEl).length;
        var count = previewEl.querySelector('.nf-exclude-count');
        var confirm = previewEl.querySelector('.nf-exclude-confirm');
        var clear = previewEl.querySelector('.nf-exclude-clear');
        // 只在值真的变了才写 DOM：MutationObserver 监听 body 的 childList，
        // 无条件改写 textContent 会不断产生 mutation，进而无限触发 scan，
        // 占满主线程导致「加载处理节点」等回调永远执行不到。
        var countText = '已选中 ' + n + ' 张';
        if (count && count.textContent !== countText) count.textContent = countText;
        if (confirm) {
            var label = n ? '确认删除 (' + n + ')' : '确认删除';
            if (confirm.textContent !== label) confirm.textContent = label;
            if (confirm.disabled !== (n === 0)) confirm.disabled = n === 0;
        }
        if (clear && clear.disabled !== (n === 0)) clear.disabled = n === 0;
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

    // 真正执行删除：只在用户点「确认删除」后调用一次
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

        showHint(li, '已剔除 ' + removed.length + ' 张照片，剩余 ' + keep.length + ' 个文件（预览已刷新）');
        return removed.length;
    }

    function confirmDelete(li, previewEl) {
        var ctx = contextFor(li);
        var sel = getSelected(previewEl);
        if (!ctx || !sel.length) return;
        var files = [], i;
        for (i = 0; i < sel.length; i++) {
            paint(sel[i].layer, false);
            files.push(sel[i].file);
        }
        previewEl._nfSelected = [];
        exclude(li, ctx, files);
        updateToolbar(previewEl);
        try { ctx.preview.map.closePopup(); } catch (e) {}
    }

    function bindPopup(li, previewEl, mp) {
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
            btn.style.marginTop = '6px';

            function refreshLabel() {
                var ctx = contextFor(li);
                var file = ctx ? fileFromLayer(ctx.preview, popup._source) : null;
                var on = !!(file && findSel(previewEl, file));
                btn.textContent = on ? '取消选中' : '选中这张照片';
                btn.className = 'btn btn-xs nf-exclude-one ' + (on ? 'btn-default' : 'btn-danger');
                return { ctx: ctx, file: file };
            }

            refreshLabel();
            btn.addEventListener('click', function (ev) {
                ev.preventDefault();
                ev.stopPropagation();
                var s = refreshLabel();
                if (!s.ctx) { showHint(li, '无法定位上传状态，请刷新页面后重试'); return; }
                if (!s.file) { showHint(li, '找不到对应照片，请重新点开点位'); return; }
                var on = !!findSel(previewEl, s.file);
                if (on) deselectFile(previewEl, s.file);
                else selectFile(previewEl, s.ctx, s.file);
                updateToolbar(previewEl);
                var n = getSelected(previewEl).length;
                showHint(li, (on ? '已取消选中，' : '已选中，') + '当前 ' + n + ' 张待删除（点「确认删除」执行）');
                refreshLabel();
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
                                'z-index:1000;cursor:crosshair;touch-action:none;user-select:none;';
        var box = document.createElement('div');
        box.style.cssText = 'position:absolute;border:2px dashed #e74c3c;' +
                            'background:rgba(231,76,60,.12);display:none;pointer-events:none;';
        overlay.appendChild(box);
        var tip = document.createElement('div');
        tip.textContent = '拖拽框选要剔除的照片 · 再次框选同一批可取消 · 按 ESC 退出';
        tip.style.cssText = 'position:absolute;top:8px;left:50%;transform:translateX(-50%);' +
            'background:rgba(0,0,0,.62);color:#fff;padding:4px 10px;border-radius:3px;' +
            'font-size:12px;white-space:nowrap;pointer-events:none;';
        overlay.appendChild(tip);
        // 挂在 .map-preview 上而不是 .leaflet-container 里：
        // mousedown 不会冒泡到 Leaflet，拖框时地图不会跟着移动。
        previewEl.appendChild(overlay);
        btn.className = btn.className.replace(/\s*active\s*/, ' ') + ' active';
        btn.title = '拖拽选择矩形；再次点击可退出框选模式';

        var sx = 0, sy = 0, dragging = false;

        function onKey(e) {
            if (e.key === 'Escape' || e.keyCode === 27) stop();
        }
        document.addEventListener('keydown', onKey);

        function local(e) {
            var m = mapEl.getBoundingClientRect();
            return { x: e.clientX - m.left, y: e.clientY - m.top };
        }
        function draw(x1, y1, x2, y2) {
            var o = overlay.getBoundingClientRect();
            var m = mapEl.getBoundingClientRect();
            box.style.display = 'block';
            box.style.left = (m.left - o.left + Math.min(x1, x2)) + 'px';
            box.style.top = (m.top - o.top + Math.min(y1, y2)) + 'px';
            box.style.width = Math.abs(x2 - x1) + 'px';
            box.style.height = Math.abs(y2 - y1) + 'px';
        }
        function stop(ev) {
            if (ev) { ev.preventDefault(); ev.stopPropagation(); }
            document.removeEventListener('keydown', onKey);
            if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
            btn.className = btn.className.replace(/\s*active\s*/, ' ');
            btn.title = '在地图上拖一个矩形，选中框内所有照片';
            previewEl._nfBoxActive = false;
            previewEl._nfStopBox = null;
        }
        function down(e) {
            e.preventDefault(); e.stopPropagation();
            var p = local(e);
            sx = p.x; sy = p.y; dragging = true;
            draw(sx, sy, sx, sy);
        }
        function move(e) {
            if (!dragging) return;
            e.preventDefault(); e.stopPropagation();
            var p = local(e);
            draw(sx, sy, p.x, p.y);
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

            var changed = toggleFiles(li, previewEl, ctx, hits);
            updateToolbar(previewEl);
            var n = getSelected(previewEl).length;
            var action = changed.removed ? ('取消选中 ' + changed.removed + ' 张') :
                                           ('新增选中 ' + changed.added + ' 张');
            showHint(li, action + '，当前 ' + n + ' 张待删除（点「确认删除」执行）');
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
            if (ctx) bindPopup(li, previewEl, ctx.preview);
            updateToolbar(previewEl);
            return;
        }
        var ctrl = document.createElement('div');
        ctrl.className = 'nf-exclude-control';
        ctrl.style.cssText = 'position:absolute;top:8px;right:50px;z-index:1100;' +
                            'display:flex;gap:6px;align-items:center;';

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-warning btn-sm nf-exclude-box-btn';
        btn.innerHTML = '<i class="fa fa-object-group"></i> 框选选择';
        btn.title = '在地图上拖一个矩形，选中框内所有照片';
        btn.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            if (previewEl._nfBoxActive && previewEl._nfStopBox) {
                previewEl._nfStopBox();
                return;
            }
            var ctx = contextFor(li);
            if (!ctx) { showHint(li, '无法定位上传状态，请刷新页面后重试'); return; }
            bindPopup(li, previewEl, ctx.preview);
            startBox(li, previewEl, btn);
        });

        var count = document.createElement('span');
        count.className = 'nf-exclude-count';
        count.style.cssText = 'background:rgba(255,255,255,.92);padding:3px 8px;' +
            'border-radius:3px;font-size:12px;color:#333;';

        var confirm = document.createElement('button');
        confirm.type = 'button';
        confirm.className = 'btn btn-danger btn-xs nf-exclude-confirm';
        confirm.textContent = '确认删除';
        confirm.disabled = true;
        confirm.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            confirmDelete(li, previewEl);
        });

        var clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'btn btn-default btn-xs nf-exclude-clear';
        clear.textContent = '清空';
        clear.disabled = true;
        clear.addEventListener('click', function (e) {
            e.preventDefault(); e.stopPropagation();
            clearSelection(li, previewEl);
        });

        ctrl.appendChild(btn);
        ctrl.appendChild(count);
        ctrl.appendChild(confirm);
        ctrl.appendChild(clear);
        if (previewEl.style.position !== 'absolute' && previewEl.style.position !== 'relative') {
            previewEl.style.position = 'relative';
        }
        previewEl.appendChild(ctrl);
        updateToolbar(previewEl);

        // 控件首次出现时立刻绑定 popup，避免用户直接点照片气泡却没有选中按钮；
        // 定时 scan 会在组件晚挂载时再次补绑。
        var initialCtx = contextFor(li);
        if (initialCtx) bindPopup(li, previewEl, initialCtx.preview);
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
            var scheduled = false;
            var mo = new MutationObserver(function () {
                // 节流：DOM 变化密集时最多每 250ms 扫描一次，
                // 避免 mutation -> scan -> 写 DOM -> mutation 的循环
                if (scheduled) return;
                scheduled = true;
                setTimeout(function () { scheduled = false; scan(); }, 250);
            });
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
