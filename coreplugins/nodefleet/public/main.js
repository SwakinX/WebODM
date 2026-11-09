/*
 * nodefleet 插件前端：在项目页"导入"下拉里加"从服务器导入"入口。
 * 点击后弹出服务器文件选择器（浏览服务器磁盘目录、勾选文件），
 * 导入时在服务器侧直接复制文件为该项目的任务（免上传）。
 * 依赖后端端点：/plugins/nodefleet/api/{csrf,projects,serverfiles,serverfiles/import}
 */
(function () {
    var CSRF = null;
    var sf = { path: '', files: [] };   // 浏览状态：当前目录 + 勾选的文件名

    function getCsrf() {
        // 优先读 cookie（Django 在渲染 csrf 输入的页面会设置）
        var m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
        if (m) return decodeURIComponent(m[1]);
        return api('/plugins/nodefleet/api/csrf').then(function (j) {
            CSRF = j.csrf;
            return j.csrf;
        });
    }
    function api(path, opts) {
        opts = opts || {};
        opts.headers = opts.headers || {};
        opts.credentials = 'same-origin';
        var needToken = opts.method === 'POST' && !opts.headers['X-CSRFToken'];
        var p = needToken
            ? Promise.resolve(CSRF || getCsrf()).then(function (t) { opts.headers['X-CSRFToken'] = t; })
            : Promise.resolve();
        return p.then(function () { return fetch(path, opts); }).then(function (r) {
            return r.json().then(function (j) {
                if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
                return j;
            });
        });
    }

    /* ---------- 服务器文件选择模态 ---------- */
    function openPicker(projectId, onDone) {
        closeModal();
        var wrap = document.createElement('div');
        wrap.id = 'nf-sf-modal';
        wrap.style.cssText = 'position:fixed;inset:0;z-index:10000;background:rgba(20,30,40,.35);';
        wrap.innerHTML =
            '<div style="position:absolute;top:6vh;left:50%;transform:translateX(-50%);width:640px;max-width:94vw;height:80vh;background:#fff;border-radius:6px;box-shadow:0 10px 40px rgba(0,0,0,.3);display:flex;flex-direction:column;">' +
            '<div style="padding:12px 16px;background:#2c3e50;color:#fff;font-size:15px;display:flex;justify-content:space-between;align-items:center;">' +
            '<span><i class="fa fa-folder-open"></i> 从服务器导入 · 选择数据文件</span>' +
            '<span style="cursor:pointer;font-size:20px;" data-nf-close>×</span></div>' +
            '<div style="padding:10px 16px;border-bottom:1px solid #eef1f4;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
            '<button class="btn btn-default btn-xs" data-nf-up><i class="fa fa-level-up"></i> 上级</button>' +
            '<span id="nf-sf-path" class="text-muted" style="font-size:12px;">/</span></div>' +
            '<div id="nf-sf-list" style="flex:1;overflow-y:auto;padding:6px 16px;font-size:13px;">加载中…</div>' +
            '<div style="padding:10px 16px;border-top:1px solid #eef1f4;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
            '<span class="text-muted" style="font-size:12px;">任务名称(可选)</span>' +
            '<input id="nf-sf-name" class="form-control input-sm" style="width:200px;" placeholder="默认取文件名">' +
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
        }.bind(wrap));
        browse('');
    }
    function closeModal() {
        var m = document.getElementById('nf-sf-modal');
        if (m) m.remove();
    }
    function browse(path) {
        var q = path ? '?path=' + encodeURIComponent(path) : '';
        api('/plugins/nodefleet/api/serverfiles' + q).then(function (j) {
            sf.path = j.path;
            var pathEl = document.getElementById('nf-sf-path');
            if (pathEl) pathEl.textContent = '/' + j.path;
            var list = document.getElementById('nf-sf-list');
            if (!list) return;
            var dirs = j.dirs.map(function (d) {
                return '<label style="display:block;margin:2px 0;"><i class="fa fa-folder" style="color:#f0ad4e;"></i> ' +
                    '<a href="javascript:void(0)" data-nf-dir="' + escAttr(d) + '">' + escHtml(d) + '</a></label>';
            }).join('');
            var files = j.files.map(function (f) {
                var ext = f.name.substring(f.name.lastIndexOf('.')).toLowerCase();
                var ok = ['.zip', '.jpg', '.jpeg', '.png', '.tif', '.tiff', '.txt'].indexOf(ext) >= 0;
                var size = (f.size / 1048576).toFixed(1) + ' MB';
                return '<label style="display:block;margin:2px 0;">' +
                    (ok ? '<input type="checkbox" class="nf-sf-check" value="' + escAttr(f.name) + '"> ' : '') +
                    '<i class="fa fa-file-archive-o" style="color:#8a949e;"></i> ' + escHtml(f.name) +
                    ' <span class="text-muted" style="font-size:11px;">' + size + '</span></label>';
            }).join('');
            list.innerHTML = dirs + files +
                (!dirs && !files ? '<div class="text-muted" style="padding:20px;text-align:center;">目录为空。把数据文件放到服务器的 imports 目录即可在这里选择。</div>' : '');
            list.querySelectorAll('[data-nf-dir]').forEach(function (a) {
                a.addEventListener('click', function () { browse(joinPath(sf.path, a.getAttribute('data-nf-dir'))); });
            });
        }).catch(function (e) {
            var list = document.getElementById('nf-sf-list');
            if (list) list.innerHTML = '<div style="color:#d9534f;padding:12px;">' + escHtml(e.message) + '</div>';
        });
    }
    function joinPath(a, b) { return a ? a + '/' + b : b; }
    function escHtml(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }
    function escAttr(s) { return escHtml(s); }

    /* ---------- 导入下拉挂载 ---------- */
    // 注意：必须返回 React 元素（ProjectListItem 用 React 渲染 importItems），
    // 不能返回原生 DOM 节点，否则 React 抛 "Objects are not valid as a React child"。
    PluginsAPI.Dashboard.onAddImportTaskItem(function (options) {
        // options: {projectId, onNewTaskAdded}
        return React.createElement('li', null,
            React.createElement('a', {
                href: 'javascript:void(0)',
                onClick: function () {
                    getCsrf().then(function () {
                        openPicker(options.projectId, options.onNewTaskAdded);
                    });
                }
            },
                React.createElement('i', { className: 'fa fa-hdd fa-fw' }),
                ' 从服务器导入'
            )
        );
    });
})();
