/*
 * nodefleet 插件前端：服务器文件选择器。
 * 在项目页"导入"下拉的"从服务器导入"入口被点击时，由 ProjectListItem 调用
 * window.NodeFleetServerPicker.open(projectId, onDone) 打开选择器；
 * 选中的文件在服务器侧直接复制为该项目的任务（免上传），worker 自动派发。
 * 依赖后端端点（本插件提供）：
 *   GET  /plugins/nodefleet/api/csrf
 *   GET  /plugins/nodefleet/api/serverfiles[?path=]
 *   POST /plugins/nodefleet/api/serverfiles/import
 */
(function () {
    var CSRF = null;
    var sf = { path: '' };   // 浏览状态：当前目录

    /* ---------- 基础工具 ---------- */
    function getCsrf() {
        // 优先读 cookie（页面里渲染过 csrf 输入时 Django 会种下）
        var m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
        if (m) return decodeURIComponent(m[1]);
        return api('/plugins/nodefleet/api/csrf').then(function (j) {
            CSRF = j.csrf;
            return CSRF;
        });
    }
    function api(path, opts) {
        opts = opts || {};
        opts.headers = opts.headers || {};
        opts.credentials = 'same-origin';
        var pre = (opts.method === 'POST' && !opts.headers['X-CSRFToken'])
            ? getCsrf().then(function (t) { opts.headers['X-CSRFToken'] = t; })
            : Promise.resolve();
        return pre.then(function () { return fetch(path, opts); }).then(function (r) {
            return r.json().then(function (j) {
                if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
                return j;
            });
        });
    }
    function escHtml(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function escAttr(s) { return escHtml(s); }
    function joinPath(a, b) { return a ? a + '/' + b : b; }

    /* ---------- 服务器文件选择模态（原生 DOM，独立于 React） ---------- */
    function openPicker(projectId, onDone) {
        closeModal();
        var wrap = document.createElement('div');
        wrap.id = 'nf-sf-modal';
        wrap.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:10000;background:rgba(20,30,40,.35);';
        wrap.innerHTML =
            '<div style="position:absolute;top:6vh;left:50%;transform:translateX(-50%);width:660px;max-width:94vw;height:82vh;background:#fff;border-radius:6px;box-shadow:0 10px 40px rgba(0,0,0,.3);display:flex;flex-direction:column;font-size:13px;">' +
            '<div style="padding:12px 16px;background:#2c3e50;color:#fff;font-size:15px;display:flex;justify-content:space-between;align-items:center;">' +
            '<span><i class="fa fa-folder-open"></i> 从服务器导入 · 选择数据文件</span>' +
            '<span style="cursor:pointer;font-size:20px;" data-nf-close>×</span></div>' +
            '<div style="padding:10px 16px;border-bottom:1px solid #eef1f4;display:flex;gap:8px;align-items:center;">' +
            '<button class="btn btn-default btn-xs" data-nf-up><i class="fa fa-level-up"></i> 上级</button>' +
            '<span id="nf-sf-path" style="color:#8a949e;font-size:12px;">/</span></div>' +
            '<div id="nf-sf-list" style="flex:1;overflow-y:auto;padding:6px 16px;">加载中…</div>' +
            '<div style="padding:10px 16px;border-top:1px solid #eef1f4;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
            '<span style="color:#8a949e;font-size:12px;">任务名称(可选)</span>' +
            '<input id="nf-sf-name" class="form-control input-sm" style="width:220px;" placeholder="默认取文件名">' +
            '<span style="flex:1;"></span>' +
            '<button class="btn btn-primary btn-sm" data-nf-import><i class="fa fa-upload"></i> 导入并开始处理</button></div>' +
            '</div>';
        document.body.appendChild(wrap);
        wrap.querySelector('[data-nf-close]').addEventListener('click', closeModal);
        wrap.addEventListener('click', function (e) { if (e.target === wrap) closeModal(); });
        wrap.querySelector('[data-nf-up]').addEventListener('click', function () {
            var parts = sf.path.split('/').filter(Boolean);
            parts.pop();
            browse(parts.join('/'));
        });
        wrap.querySelector('[data-nf-import]').addEventListener('click', function () {
            var checked = Array.prototype.slice.call(wrap.querySelectorAll('.nf-sf-check:checked')).map(function (b) { return b.value; });
            if (!checked.length) { alert('请先勾选文件（支持 zip / 图片 / txt-GCP）'); return; }
            var name = wrap.querySelector('#nf-sf-name').value.trim();
            var btn = this;
            btn.disabled = true;
            api('/plugins/nodefleet/api/serverfiles/import', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: 'dir=' + encodeURIComponent(sf.path) +
                    checked.map(function (f) { return '&files=' + encodeURIComponent(f); }).join('') +
                    '&project=' + encodeURIComponent(projectId) + '&name=' + encodeURIComponent(name)
            }).then(function (j) {
                closeModal();
                if (onDone) onDone(j);
            }).catch(function (e) {
                btn.disabled = false;
                alert('导入失败：' + e.message);
            });
        });
        browse('');
    }
    function closeModal() {
        var m = document.getElementById('nf-sf-modal');
        if (m) m.remove();
    }
    function browse(path) {
        sf.path = path;
        var q = path ? '?path=' + encodeURIComponent(path) : '';
        api('/plugins/nodefleet/api/serverfiles' + q).then(function (j) {
            sf.path = j.path;
            var pathEl = document.getElementById('nf-sf-path');
            if (pathEl) pathEl.textContent = '/' + j.path;
            var list = document.getElementById('nf-sf-list');
            if (!list) return;
            var dirs = j.dirs.map(function (d) {
                return '<label style="display:block;margin:2px 0;">' +
                    '<a href="javascript:void(0)" data-nf-dir="' + escAttr(d) + '"><i class="fa fa-folder" style="color:#f0ad4e;"></i> ' + escHtml(d) + '</a></label>';
            }).join('');
            var files = j.files.map(function (f) {
                var ext = f.name.substring(f.name.lastIndexOf('.')).toLowerCase();
                var ok = ['.zip', '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.txt'].indexOf(ext) >= 0;
                var size = (f.size / 1048576).toFixed(1) + ' MB';
                return '<label style="display:block;margin:2px 0;">' +
                    (ok ? '<input type="checkbox" class="nf-sf-check" value="' + escAttr(f.name) + '"> ' : '') +
                    '<i class="fa fa-file-archive-o" style="color:#8a949e;"></i> ' + escHtml(f.name) +
                    ' <span style="color:#9aa4ae;font-size:11px;">' + size + '</span></label>';
            }).join('');
            list.innerHTML = dirs + files +
                (!dirs && !files ? '<div style="color:#9aa4ae;padding:20px;text-align:center;">目录为空。把数据文件放到服务器的导入目录即可在这里选择：<br><code style="color:#2c3e50;user-select:all;">' + escHtml(j.root || '') + '</code></div>' : '');
            list.querySelectorAll('[data-nf-dir]').forEach(function (a) {
                a.addEventListener('click', function () { browse(joinPath(sf.path, a.getAttribute('data-nf-dir'))); });
            });
        }).catch(function (e) {
            var list = document.getElementById('nf-sf-list');
            if (list) list.innerHTML = '<div style="color:#d9534f;padding:12px;">' + escHtml(e.message) + '</div>';
        });
    }

    /* ---------- 全局入口（ProjectListItem 的导入菜单调用） ---------- */
    window.NodeFleetServerPicker = {
        open: function (projectId, onDone) {
            getCsrf().then(function () { openPicker(projectId, onDone); });
        }
    };
})();
