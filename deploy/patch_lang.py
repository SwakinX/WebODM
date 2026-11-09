# -*- coding: utf-8 -*-
"""把中文支持固化进 WebODM 镜像（在 docker build 阶段执行）。

做三件事：
1. ProcessingNodeOption.jsx 里参数名/说明用 _() 包裹，并把参数名渲染为「中文名 (flag)」。
2. logged_in_base.html 用户菜单里加语言切换下拉框（原来只有 dev_tools 页能切换）。
3. 默认语言由 settings_override.py（Dockerfile COPY）负责，本脚本不再改写。

由 Dockerfile 再执行 webpack 重建 bundles。
"""
import io
import os

W = '/webodm'

JSX = os.path.join(W, 'app/static/app/js/components/ProcessingNodeOption.jsx')
TPL = os.path.join(W, 'app/templates/app/logged_in_base.html')


def read(p):
    with io.open(p, encoding='utf-8') as f:
        return f.read()


def write(p, s):
    with io.open(p, 'w', encoding='utf-8') as f:
        f.write(s)


# 1) 参数名与说明：值保留 flag，显示「中文名 (flag)」
s = read(JSX)

# 兼容原始镜像（{this.props.name} / title={this.props.help}）与已打过补丁的形式
for a, b in (
    ('title={this.props.help}', "title={_(this.props.help || '')}"),
    ('<label>{this.props.name}', '<label>{formatOptionName(this.props.name)}'),
    ('<label>{_(this.props.name)}', '<label>{formatOptionName(this.props.name)}'),
):
    s = s.replace(a, b)

assert "title={_(this.props.help || '')}" in s, 'ProcessingNodeOption.jsx: help 锚点未找到'
assert '<label>{formatOptionName(this.props.name)}' in s, 'ProcessingNodeOption.jsx: name 锚点未找到'

HELPER = u"""
// 参数名显示为「中文名 (flag)」：未翻译时仅显示 flag，保证 flag 始终可见
const formatOptionName = (name) => {
    const t = _(name);
    return t === name ? name : `${t} (${name})`;
};
"""

if 'const formatOptionName' not in s:
    anchor = "const warnings = {"
    assert s.count(anchor) == 1, 'ProcessingNodeOption.jsx: warnings 锚点未找到'
    s = s.replace(anchor, HELPER.lstrip('\n') + '\n' + anchor, 1)

write(JSX, s)
print('patched ProcessingNodeOption.jsx')

# 2) 语言下拉框
LANG_BLOCK = u"""                <li class="language-switcher">
                    {% get_current_language as CUR_LANG %}
                    <form action="{% url 'set_language' %}" method="post" style="padding: 4px 16px; margin: 0;">
                        {% csrf_token %}
                        <input name="next" type="hidden" value="{{ request.get_full_path }}" />
                        <i class="fa fa-globe fa-fw"></i>
                        <select name="language" aria-label="Language" class="form-control input-sm" style="display: inline-block; width: auto; margin-left: 6px;" onchange="this.form.submit()">
                            <option value="zh-hans"{% if CUR_LANG == 'zh-hans' or CUR_LANG == 'zh-cn' %} selected{% endif %}>简体中文</option>
                            <option value="zh-hant"{% if CUR_LANG == 'zh-hant' or CUR_LANG == 'zh-tw' %} selected{% endif %}>繁體中文</option>
                            <option value="en"{% if CUR_LANG == 'en' or CUR_LANG == 'en-us' or CUR_LANG == 'en-gb' %} selected{% endif %}>English</option>
                            <option value="ja"{% if CUR_LANG == 'ja' %} selected{% endif %}>日本語</option>
                            <option value="fr"{% if CUR_LANG == 'fr' %} selected{% endif %}>Français</option>
                            <option value="de"{% if CUR_LANG == 'de' %} selected{% endif %}>Deutsch</option>
                            <option value="es"{% if CUR_LANG == 'es' %} selected{% endif %}>Español</option>
                        </select>
                        <noscript><button type="submit" class="btn btn-default btn-sm">OK</button></noscript>
                    </form>
                </li>
                <li class="divider"></li>
"""

s = read(TPL)
anchor = '<ul class="dropdown-menu dropdown-user">'
assert s.count(anchor) == 1, 'logged_in_base.html: 菜单锚点未找到'
if 'language-switcher' not in s:
    s = s.replace(anchor, anchor + '\n' + LANG_BLOCK, 1)
    write(TPL, s)
    print('patched logged_in_base.html')
