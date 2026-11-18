/*
 * 本机文件夹上传：在 WebODM 项目卡片的上传按钮组里加一个「选择文件夹」按钮。
 * 选中文件夹后，把其中所有允许的文件（含子文件夹）一次性加入该卡片已有的
 * Dropzone 实例，后续流程与「Select Images and GCP」完全一致（editing 状态、
 * 上传、commit、Start Processing 都由原组件负责）。
 *
 * 不改前端 bundle：Dropzone 会把实例挂在挂载元素上（vendor/dropzone.js
 * 的 element.dropzone = this），项目卡片是 li.project-list-item。
 */
(function () {
    'use strict';

    var ITEM_SELECTOR = 'li.project-list-item';
    var GROUP_SELECTOR = '.asset-download-buttons';
    var BTN_CLASS = 'nf-folder-pick-btn';
    var HINT_CLASS = 'nf-folder-pick-hint';

    // 与 Dropzone 的 acceptedFiles 保持一致；文件夹里常有缓存/工程文件，先过滤掉
    var ALLOWED_EXT = [
        '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.bmp', '.webp',
        '.dng', '.nef', '.heic', '.txt', '.las', '.laz', '.gpx', '.srt',
        '.mp4', '.mov', '.avi', '.mkv'
    ];

    function isAllowed(name) {
        var s = String(name || '');
        var dot = s.lastIndexOf('.');
        if (dot < 0) return false;
        return ALLOWED_EXT.indexOf(s.slice(dot).toLowerCase()) >= 0;
    }

    // 提示改成浮层：绝对定位不参与布局，不会把导入按钮挤走；
    // 显示 9 秒，鼠标悬停时暂停计时，点一下可立即关闭。
    function showHint(li, msg) {
        var old = li.querySelector('.' + HINT_CLASS);
        if (old && old.parentNode) old.parentNode.removeChild(old);

        var host = li.querySelector('.project-buttons') || li;
        if (window.getComputedStyle(host).position === 'static') {
            host.style.position = 'relative';
        }

        var tip = document.createElement('div');
        tip.className = HINT_CLASS;
        tip.textContent = msg;
        tip.title = '点击关闭';
        tip.style.cssText = 'position:absolute;right:0;top:100%;margin-top:8px;z-index:1500;' +
            'background:#2c3e50;color:#fff;padding:7px 12px;border-radius:5px;' +
            'font-size:12px;line-height:1.5;max-width:520px;text-align:left;' +
            'box-shadow:0 3px 10px rgba(0,0,0,.22);cursor:pointer;';
        host.appendChild(tip);

        var timer = setTimeout(dismiss, 9000);
        function dismiss() {
            clearTimeout(timer);
            if (tip.parentNode) tip.parentNode.removeChild(tip);
        }
        tip.addEventListener('click', dismiss);
        tip.addEventListener('mouseenter', function () { clearTimeout(timer); });
        tip.addEventListener('mouseleave', function () {
            clearTimeout(timer);
            timer = setTimeout(dismiss, 2500);
        });
    }

    // 同批内 / 与已有文件重名时加序号，避免不同子目录的同名影像互相覆盖
    function dedupe(dz, files) {
        var used = {};
        var i, f, name, base, ext, dot, n;
        var existing = dz.files || [];
        for (i = 0; i < existing.length; i++) {
            f = existing[i];
            if (files.indexOf(f) < 0 && f.upload && f.upload.filename) {
                used[f.upload.filename] = 1;
            }
        }
        for (i = 0; i < files.length; i++) {
            f = files[i];
            if (!f.upload) continue;
            name = f.upload.filename || f.name;
            if (!used[name]) {
                used[name] = 1;
                continue;
            }
            dot = name.lastIndexOf('.');
            base = dot > 0 ? name.slice(0, dot) : name;
            ext = dot > 0 ? name.slice(dot) : '';
            n = 1;
            while (used[base + '_' + n + ext]) n++;
            f.upload.filename = base + '_' + n + ext;
            used[f.upload.filename] = 1;
        }
    }

    /* ---------- 内容级去重 ----------
     * 同名不同内容要保留（不同子目录可能真是两张不同的片子），所以改名逻辑保留；
     * 但「名字 + 大小 + 修改时间」全同的，几乎一定是同一张片子的副本，直接跳过。
     * 不读文件内容，纯元数据判断，几百张也是毫秒级。
     */
    function fingerprint(f) {
        return [f.name, f.size, f.lastModified || 0].join('|');
    }

    function queueFingerprints(dz) {
        var set = {};
        var list = (dz && dz.files) || [];
        for (var i = 0; i < list.length; i++) set[fingerprint(list[i])] = true;
        return set;
    }

    function dropDuplicates(seen, files) {
        var kept = [], dropped = 0, i, key;
        for (i = 0; i < files.length; i++) {
            key = fingerprint(files[i]);
            if (seen[key]) { dropped++; continue; }
            seen[key] = true;
            kept.push(files[i]);
        }
        return { files: kept, dropped: dropped };
    }

    /* ---------- 统一入队 ----------
     * 按钮选目录、拖入一个/多个文件夹都走这里：过滤 → 去重 → addFile → 同名改名 →
     * 补发 addedfiles → 提示。保证两条入口的行为完全一致。
     */
    function enqueueFiles(li, dz, rawFiles, skippedNonImage) {
        var files = rawFiles.filter(function (f) { return isAllowed(f.name); });
        var skipped = (skippedNonImage || 0) + (rawFiles.length - files.length);
        if (!files.length) {
            showHint(li, '没有可上传的影像文件' + (skipped ? '（已跳过 ' + skipped + ' 个）' : ''));
            return;
        }

        // 先按「名字 + 大小 + 修改时间」剔除队列里已存在的同一张片子
        var uniq = dropDuplicates(queueFingerprints(dz), files);
        files = uniq.files;
        var dup = uniq.dropped;
        if (!files.length) {
            showHint(li, '这 ' + dup + ' 个文件已在队列中，无需重复添加');
            return;
        }

        files.forEach(function (f) { dz.addFile(f); });
        // 剩下的同名但内容不同的，仍按老规则加序号保留
        dedupe(dz, files);
        // Dropzone 的 addFile 只触发 addedfile；原组件的业务逻辑挂在
        // addedfiles 上（统计、重名、进入 editing 状态），必须补发一次。
        if (typeof dz.emit === 'function') dz.emit('addedfiles', files);

        var tail = [];
        if (skipped) tail.push('跳过 ' + skipped + ' 个非影像文件');
        if (dup) tail.push('跳过 ' + dup + ' 个重复文件');
        showHint(li, '已加入 ' + files.length + ' 个文件' +
                 (tail.length ? '（' + tail.join('，') + '）' : ''));
    }

    /* ---------- 拖拽解析：一个 entry 展开成完整文件列表 ---------- */
    function collectFiles(entry) {
        return new Promise(function (resolve) {
            if (!entry) { resolve([]); return; }
            if (entry.isFile) {
                entry.file(function (f) { resolve([f]); }, function () { resolve([]); });
                return;
            }
            if (!entry.isDirectory) { resolve([]); return; }
            var reader = entry.createReader();
            var batch = [];
            var readMore = function () {
                // readEntries 单次最多返回 100 条，必须读空为止
                reader.readEntries(function (items) {
                    if (!items.length) {
                        Promise.all(batch.map(collectFiles)).then(function (arrs) {
                            var flat = [];
                            arrs.forEach(function (a) { flat = flat.concat(a); });
                            resolve(flat);
                        });
                        return;
                    }
                    Array.prototype.push.apply(batch, items);
                    readMore();
                }, function () { resolve([]); });
            };
            readMore();
        });
    }

    function attach(li) {
        if (!li || li.querySelector('.' + BTN_CLASS)) return;
        var dz = li.dropzone;
        if (!dz || typeof dz.addFile !== 'function') return;
        var group = li.querySelector(GROUP_SELECTOR);
        if (!group) return;

        var input = document.createElement('input');
        input.type = 'file';
        input.setAttribute('webkitdirectory', '');
        input.setAttribute('directory', '');
        input.multiple = true;
        input.style.display = 'none';

        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-primary btn-sm ' + BTN_CLASS;
        btn.title = '选择一个文件夹导入（可反复点击累加），或直接把一个 / 多个文件夹拖到卡片上';
        btn.innerHTML = '<i class="glyphicon glyphicon-folder-open"></i> ' +
                        '<span class="hidden-xs">导入文件夹</span>';

        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            input.click();
        });

        input.addEventListener('change', function () {
            var all = Array.prototype.slice.call(input.files || []);
            input.value = '';                 // 允许反复选同一个文件夹，多次累加
            var current = li.dropzone;
            if (!current || typeof current.addFile !== 'function') return;
            enqueueFiles(li, current, all, 0);
        });

        // 拖入一个或多个文件夹：Dropzone 本身不认目录，这里在捕获阶段接管；
        // 纯文件拖拽不拦截，仍走 Dropzone 原有逻辑。
        var dropHost = dz.element || li;
        dropHost.addEventListener('drop', function (e) {
            var dt = e.dataTransfer;
            if (!dt || !dt.items || !dt.items.length) return;
            var entries = [], hasDir = false, i, en;
            for (i = 0; i < dt.items.length; i++) {
                if (dt.items[i].kind !== 'file') continue;
                en = dt.items[i].webkitGetAsEntry && dt.items[i].webkitGetAsEntry();
                if (!en) continue;
                entries.push(en);
                if (en.isDirectory) hasDir = true;
            }
            if (!hasDir) return;
            e.preventDefault();
            e.stopPropagation();
            // 我们在捕获阶段吃掉了 drop，Dropzone 收不到事件就不会自己清拖拽态，
            // 表现为卡片上一直挂着「拖到这里上传」的高亮/图标。这里手动清掉。
            var hoverEl = dz.element || li;
            hoverEl.classList.remove('dz-drag-hover');
            Promise.all(entries.map(collectFiles)).then(function (arrs) {
                hoverEl.classList.remove('dz-drag-hover');
                var flat = [];
                arrs.forEach(function (a) { flat = flat.concat(a); });
                var current = li.dropzone;
                if (current && typeof current.addFile === 'function') {
                    enqueueFiles(li, current, flat, 0);
                }
            });
        }, true);

        li.appendChild(input);
        group.insertBefore(btn, group.children[1] || null);   // 紧跟上传按钮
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
                setTimeout(function () { scheduled = false; scan(); }, 250);
            });
            mo.observe(document.body, { childList: true, subtree: true });
        }
        setInterval(scan, 3000);   // React 重建卡片后的兜底
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', start);
    } else {
        start();
    }
})();
