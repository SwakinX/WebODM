/*
 * nodefleet 插件前端：服务器文件选择器。
 * 在项目页"导入"下拉的"从服务器导入"入口被点击时，由 ProjectListItem 调用
 * window.NodeFleetServerPicker.open(projectId, onDone) 打开选择器。
 * 可从磁盘根目录/任意绝对路径浏览，勾选文件或文件夹后在服务器侧复制为任务（免上传）。
 * 依赖后端端点（本插件提供）：
 *   GET  /plugins/nodefleet/api/csrf
 *   GET  /plugins/nodefleet/api/serverfiles[?path=绝对路径]
 *   POST /plugins/nodefleet/api/serverfiles/import
 */
(function () {
    var CSRF = null;
    var sf = { path: '', parent: '' };   // 浏览状态：当前绝对路径、上级路径

    /* ---------- 基础工具 ---------- */
    function getCsrf() {
        // 契约：始终返回 Promise。以前命中 cookie 时直接返回字符串，
        // open()/api() 对它调 .then() 会抛 "getCsrf(...).then is not a function"，
        // 表现为点「从服务器导入」完全没反应。
        var m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
        if (m) return Promise.resolve(decodeURIComponent(m[1]));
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
            ? Promise.resolve(getCsrf()).then(function (t) { opts.headers['X-CSRFToken'] = t; })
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

    /* ---------- 服务器文件选择模态（原生 DOM，独立于 React） ---------- */
    function closeModal() {
        var m = document.getElementById('nf-sf-modal');
        if (m) m.remove();
    }

    function browse(path) {
        sf.path = path || '';
        var q = path ? '?path=' + encodeURIComponent(path) : '';
        api('/plugins/nodefleet/api/serverfiles' + q).then(function (j) {
            sf.path = j.path || '';
            sf.parent = j.parent || '';
            var pathEl = document.getElementById('nf-sf-path');
            if (pathEl) pathEl.textContent = j.root_view ? '此电脑 / 可用磁盘' : (j.path || '');
            var list = document.getElementById('nf-sf-list');
            if (!list) return;
            // 目录：复选框=导入该文件夹内的文件，链接=进入该文件夹
            var dirs = (j.dirs || []).map(function (d) {
                return '<div style="margin:2px 0;">' +
                    '<input type="checkbox" class="nf-sf-check" value="dir:' + escAttr(d.name) + '" title="勾选后导入该文件夹内的文件（仅一层）"> ' +
                    '<a href="javascript:void(0)" data-nf-dir="' + escAttr(d.path) + '"><i class="fa fa-folder" style="color:#f0ad4e;"></i> ' + escHtml(d.name) + '</a></div>';
            }).join('');
            var files = (j.files || []).map(function (f) {
                var size = (f.size / 1048576).toFixed(1) + ' MB';
                return '<label style="display:block;margin:2px 0;">' +
                    (f.allowed ? '<input type="checkbox" class="nf-sf-check" value="' + escAttr(f.name) + '"> '
                               : '<span style="display:inline-block;width:18px;"></span> ') +
                    '<i class="fa fa-file-o" style="color:#8a949e;"></i> ' + escHtml(f.name) +
                    ' <span style="color:#9aa4ae;font-size:11px;">' + size + '</span></label>';
            }).join('');
            list.innerHTML = dirs + files +
                (!dirs && !files ? '<div style="color:#9aa4ae;padding:20px;text-align:center;">目录为空或没有访问权限。</div>' : '');
            list.querySelectorAll('[data-nf-dir]').forEach(function (a) {
                a.addEventListener('click', function (e) {
                    e.preventDefault();
                    browse(a.getAttribute('data-nf-dir'));
                });
            });
        }).catch(function (e) {
            var list = document.getElementById('nf-sf-list');
            if (list) list.innerHTML = '<div style="color:#d9534f;padding:12px;">' + escHtml(e.message) + '</div>';
        });
    }

    function openPicker(projectId, onDone) {
        closeModal();
        var wrap = document.createElement('div');
        wrap.id = 'nf-sf-modal';
        wrap.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;z-index:10000;background:rgba(20,30,40,.35);';
        wrap.innerHTML =
            '<div style="position:absolute;top:6vh;left:50%;transform:translateX(-50%);width:760px;max-width:94vw;height:82vh;background:#fff;border-radius:6px;box-shadow:0 10px 40px rgba(0,0,0,.3);display:flex;flex-direction:column;font-size:13px;">' +
            '<div style="padding:12px 16px;background:#2c3e50;color:#fff;font-size:15px;display:flex;justify-content:space-between;align-items:center;">' +
            '<span><i class="fa fa-folder-open"></i> 从服务器导入 · 选择文件或文件夹</span>' +
            '<span style="cursor:pointer;font-size:20px;" data-nf-close>×</span></div>' +
            '<div style="padding:10px 16px;border-bottom:1px solid #eef1f4;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
            '<button class="btn btn-default btn-xs" data-nf-up><i class="fa fa-level-up"></i> 上级</button> ' +
            '<button class="btn btn-default btn-xs" data-nf-root><i class="fa fa-hdd-o"></i> 磁盘</button> ' +
            '<input id="nf-sf-goto" class="form-control input-sm" style="flex:1;min-width:200px;" placeholder="输入服务器绝对路径后回车跳转">' +
            '<button class="btn btn-default btn-xs" data-nf-goto><i class="fa fa-arrow-right"></i> 跳转</button></div>' +
            '<div id="nf-sf-path" style="padding:4px 16px;color:#2c3e50;font-size:12px;word-break:break-all;border-bottom:1px solid #eef1f4;"></div>' +
            '<div style="padding:4px 16px;color:#8a949e;font-size:11px;border-bottom:1px solid #eef1f4;">仅导入文件，不会自动开始处理；导入后请在任务列表设置节点与参数，再点 Start Processing。</div>' +
            '<div id="nf-sf-list" style="flex:1;overflow-y:auto;padding:6px 16px;">加载中…</div>' +
            '<div style="padding:10px 16px;border-top:1px solid #eef1f4;display:flex;gap:8px;align-items:center;flex-wrap:wrap;">' +
            '<span style="color:#8a949e;font-size:12px;">任务名称(可选)</span>' +
            '<input id="nf-sf-name" class="form-control input-sm" style="width:220px;" placeholder="默认取文件名">' +
            '<span style="flex:1;"></span>' +
            '<span class="nf-hint" style="font-size:11px;">文件夹递归收集数据文件</span> ' +
            '<button class="btn btn-primary btn-sm" data-nf-import><i class="fa fa-upload"></i> 导入文件</button></div>' +
            '</div>';
        document.body.appendChild(wrap);

        wrap.querySelector('[data-nf-close]').addEventListener('click', closeModal);
        wrap.addEventListener('click', function (e) { if (e.target === wrap) closeModal(); });
        wrap.querySelector('[data-nf-up]').addEventListener('click', function () { browse(sf.parent || ''); });
        wrap.querySelector('[data-nf-root]').addEventListener('click', function () { browse(''); });
        var goto = wrap.querySelector('#nf-sf-goto');
        function doGoto() {
            var v = (goto.value || '').trim();
            if (v) browse(v);
        }
        wrap.querySelector('[data-nf-goto]').addEventListener('click', doGoto);
        goto.addEventListener('keydown', function (e) { if (e.key === 'Enter') doGoto(); });

        wrap.querySelector('[data-nf-import]').addEventListener('click', function () {
            var checked = Array.prototype.slice.call(wrap.querySelectorAll('.nf-sf-check:checked')).map(function (b) { return b.value; });
            if (!checked.length) { alert('请先勾选文件或文件夹（支持 zip / 图片 / txt-GCP）'); return; }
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

    /* ---------- 全局入口（ProjectListItem 的导入菜单调用） ---------- */
    window.NodeFleetServerPicker = {
        open: function (projectId, onDone) {
            Promise.resolve(getCsrf()).then(function () { openPicker(projectId, onDone); });
        }
    };
})();
