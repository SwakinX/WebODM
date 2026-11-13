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

    function showHint(li, msg) {
        var old = li.querySelector('.' + HINT_CLASS);
        if (old && old.parentNode) old.parentNode.removeChild(old);
        var span = document.createElement('span');
        span.className = HINT_CLASS;
        span.textContent = msg;
        span.style.cssText = 'color:#18bc9c;font-size:12px;margin-left:8px;';
        var host = li.querySelector('.project-buttons') || li;
        host.appendChild(span);
        setTimeout(function () {
            if (span.parentNode) span.parentNode.removeChild(span);
        }, 4500);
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
        btn.title = '选择本机文件夹，把其中所有影像（含子文件夹）加入上传队列';
        btn.innerHTML = '<i class="glyphicon glyphicon-folder-open"></i> ' +
                        '<span class="hidden-xs">选择文件夹</span>';

        btn.addEventListener('click', function (e) {
            e.preventDefault();
            e.stopPropagation();
            input.click();
        });

        input.addEventListener('change', function () {
            var all = Array.prototype.slice.call(input.files || []);
            input.value = '';                 // 允许再次选择同一个文件夹
            var current = li.dropzone;
            if (!current || typeof current.addFile !== 'function') return;

            var files = all.filter(function (f) { return isAllowed(f.name); });
            var skipped = all.length - files.length;
            if (!files.length) {
                showHint(li, skipped ? '文件夹内没有可上传的影像文件' : '文件夹为空');
                return;
            }

            files.forEach(function (f) { current.addFile(f); });
            dedupe(current, files);
            // Dropzone 的 addFile 只触发 addedfile；原组件的业务逻辑挂在
            // addedfiles 上（统计、重名、进入 editing 状态），必须补发一次。
            if (typeof current.emit === 'function') current.emit('addedfiles', files);

            showHint(li, '已加入 ' + files.length + ' 个文件' +
                     (skipped ? '（跳过 ' + skipped + ' 个非影像文件）' : ''));
        });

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
