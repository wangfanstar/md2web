"""将 Markdown 文件夹转成 Docsify 离线文档站。"""

import argparse
import html
import hashlib
import json
import os
import re
import shutil
import struct
import sys
import urllib.error
import urllib.parse
import urllib.request
from urllib.parse import quote
from pathlib import Path
from html.parser import HTMLParser
from server import folder_sources
from server import references as reference_tools
from server import config as server_config

ROOT = Path(__file__).parent
DOCS_DIR = ROOT / "docs"
LIB_DIR = DOCS_DIR / "lib"
MD_DIR = DOCS_DIR / "md"
CONFIG_PATH = None
# 站点页面与数据统一放在 docs/html/，docs 根目录只保留总览 index.html
HTML_DIR = DOCS_DIR / "html"
# html/ 下页面用 <base href="../"> 让所有相对路径（含 API）都相对站点根解析
HTML_BASE = "../"
# docsify 取 md/侧栏文件的基准：从 html/ 回到 docs/
DOCSIFY_BASE_PATH = "../"
HTML_PREFIX = "html/"
# 站点默认标题（可用 --title 覆盖）
DEFAULT_TITLE = "GT文档知识库"


class BuildError(Exception):
    """构建期间的致命错误，由 main 统一打印并退出。"""


def parse_args(argv=None):
    """解析命令行参数。"""
    parser = argparse.ArgumentParser(
        description="将 docs/md 下的 Markdown 转成离线可用的 Docsify 文档站。"
    )
    parser.add_argument("--title", default=DEFAULT_TITLE, help="站点标题，默认「%s」" % DEFAULT_TITLE)
    parser.add_argument("--offline", action="store_true", help="严格离线构建：依赖缺失时提示，不尝试网络下载")
    parser.add_argument("--allow-empty", action="store_true", help="仓库管理重建时允许没有文档，生成空站点入口")
    parser.add_argument('--config', help='按指定的认证服务配置生成仓库入口')
    parser.add_argument('--reconcile-config', action='store_true', help='启动重建时清理手动删除的目录配置')
    parser.add_argument(
        "--index-only",
        "--refresh-index-only",
        action="store_true",
        dest="index_only",
        help="仅重建搜索索引与离线数据，跳过依赖检查与站点文件生成",
    )
    return parser.parse_args(argv)


def display_path(path: Path) -> str:
    """优先显示相对仓库路径；仓库外目录显示绝对路径。"""
    try:
        return str(path.relative_to(ROOT))
    except ValueError:
        return str(path)


def scan_markdown(md_dir, allow_empty=False) -> list:
    """递归收集 docs/md 下的 .md 相对路径（posix），跳过隐藏路径。

    仅收集小写 .md 扩展名：docsify 按大小写敏感匹配扩展名，
    .MD 等变体虽可收集但页面会 404，因此打印警告并跳过。
    """
    root = Path(os.path.abspath(str(md_dir)))
    if not root.is_dir():
        raise BuildError(
            f"源文档目录不存在: {display_path(root)}，请创建该目录并放入 .md 文档"
        )
    files = []
    for candidate in folder_sources.walk_paths(root):
        path = Path(candidate)
        if not path.is_file():
            continue
        try:
            relative = path.relative_to(root)
        except ValueError:
            continue
        if path.suffix == ".md":
            files.append(relative.as_posix())
        elif path.suffix.lower() == ".md":
            print(f"  [警告] 跳过非小写扩展名文档: {display_path(path)}（请重命名为 .md）")
    files.sort()
    if not files and not allow_empty:
        raise BuildError(
            f"源文档目录中没有 .md 文件: {display_path(root)}，请放入文档后重试"
        )
    return files


def read_markdown(path: Path) -> str:
    """读取 Markdown 文档，失败时抛出带文件路径的 BuildError。"""
    try:
        return Path(path).read_text(encoding="utf-8")
    except UnicodeDecodeError as error:
        raise BuildError(f"文档不是 UTF-8 编码: {display_path(path)} ({error})") from error
    except OSError as error:
        raise BuildError(f"读取文档失败: {display_path(path)} ({error})") from error


# ---- 离线资源（jsdelivr CDN）----
def scan_markdown_snapshot(md_dir, allow_empty=False):
    for attempt in range(3):
        files = scan_markdown(md_dir, allow_empty=allow_empty)
        try:
            content = {rel: read_markdown(Path(md_dir) / rel) for rel in files}
            return files, content
        except BuildError as error:
            if not isinstance(error.__cause__, (FileNotFoundError, NotADirectoryError)) or attempt == 2:
                raise
    raise BuildError('源目录持续变化，请稍后重新构建')


ASSETS = {
    # Docsify 核心
    "docsify.min.js": "https://cdn.jsdelivr.net/npm/docsify@4.13.1/lib/docsify.min.js",
    "docsify.min.css": "https://cdn.jsdelivr.net/npm/docsify@4.13.1/lib/themes/vue.css",
    # 插件
    "zoom-image.min.js": "https://cdn.jsdelivr.net/npm/docsify@4.13.1/lib/plugins/zoom-image.min.js",
    "front-matter.min.js": "https://cdn.jsdelivr.net/npm/docsify@4.13.1/lib/plugins/front-matter.min.js",
    # Prism 代码高亮（站点由 docsify 内置核心，独立源码页使用本地核心与常用语言组件）
    "prism.min.css": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/themes/prism.min.css",
    "prism-core.min.js": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/components/prism-core.min.js",
    "components/prism-clike.min.js": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/components/prism-clike.min.js",
    "components/prism-c.min.js": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/components/prism-c.min.js",
    "components/prism-cpp.min.js": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/components/prism-cpp.min.js",
    "components/prism-bash.min.js": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/components/prism-bash.min.js",
    "components/prism-python.min.js": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/components/prism-python.min.js",
    "prism-autoloader.min.js": "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/plugins/autoloader/prism-autoloader.min.js",
    # Mermaid 图形渲染（离线）
    "mermaid.min.js": "https://cdn.jsdelivr.net/npm/mermaid@11.17.2/dist/mermaid.min.js",
    # Markdown 渲染（编辑器实时预览，离线）
    "marked.min.js": "https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js",
    # 前端内容净化（登录编辑前的阅读页/预览页统一净化）
    "purify.min.js": "https://cdn.jsdelivr.net/npm/dompurify@3.1.6/dist/purify.min.js",
    # KaTeX 数学公式（离线，含 20 个 woff2 字体）
    "katex/katex.min.js": "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js",
    "katex/katex.min.css": "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css",
    "katex/auto-render.min.js": "https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/contrib/auto-render.min.js",
    **{
        f"katex/fonts/{name}.woff2": f"https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/fonts/{name}.woff2"
        for name in (
            "KaTeX_AMS-Regular",
            "KaTeX_Caligraphic-Bold",
            "KaTeX_Caligraphic-Regular",
            "KaTeX_Fraktur-Bold",
            "KaTeX_Fraktur-Regular",
            "KaTeX_Main-Bold",
            "KaTeX_Main-BoldItalic",
            "KaTeX_Main-Italic",
            "KaTeX_Main-Regular",
            "KaTeX_Math-BoldItalic",
            "KaTeX_Math-Italic",
            "KaTeX_SansSerif-Bold",
            "KaTeX_SansSerif-Italic",
            "KaTeX_SansSerif-Regular",
            "KaTeX_Script-Regular",
            "KaTeX_Size1-Regular",
            "KaTeX_Size2-Regular",
            "KaTeX_Size3-Regular",
            "KaTeX_Size4-Regular",
            "KaTeX_Typewriter-Regular",
        )
    },
}

# Prism 语言组件已全量内置在 docs/lib/components/（1.29.0），离线构建直接复用；
# 仅当文档出现新增语言且本地缺失时才尝试下载。
PRISM_COMPONENTS_CDN = "https://cdn.jsdelivr.net/npm/prismjs@1.29.0/components/"
PRISM_CORE_LANGS = {"markup", "css", "clike", "javascript"}  # docsify 内置的 Prism 已包含

# autoloader 内置依赖表（1.29.0）的缺漏补充：这些组件依赖其他组件但表里没有
PRISM_EXTRA_DEPS = {
    "cuda": ["cpp"],
}

# autoloader 依赖表/别名表提取失败时的兜底（常见语言）
FALLBACK_PRISM_DEPS = {
    "c": ["clike"], "cpp": ["c"], "csharp": ["clike"], "java": ["clike"],
    "javascript": ["clike"], "typescript": ["javascript"], "kotlin": ["clike"],
    "go": ["clike"], "rust": [], "swift": ["clike"], "php": ["markup-templating"],
    "ruby": ["clike"], "scala": ["java"], "sql": [], "yaml": [], "python": [],
    "bash": [], "markdown": ["markup"], "json": [],
}
FALLBACK_PRISM_ALIASES = {
    "py": "python", "sh": "bash", "shell": "bash", "zsh": "bash",
    "yml": "yaml", "html": "markup", "xml": "markup", "svg": "markup",
    "js": "javascript", "ts": "typescript", "cs": "csharp",
}

# Prism 没有对应组件的语言 → 用最接近的语法高亮（构建时改围栏语言，不影响源文件）
PRISM_LANG_FALLBACK = {
    "cuda": "cpp",
    "p4": "c",
    "asm": "nasm",
}

# 由前端插件渲染、不交给 Prism 的语言
IGNORED_FENCE_LANGS = {"mermaid", "packetdiag"}
# 纯文本围栏由 Prism 核心处理，不需要下载组件（prism-text/plain 并不存在，会 404）
PLAIN_FENCE_LANGS = {"text", "plain", "plaintext", "txt"}

SEARCH_DEPTH = 4

WEB_DIR = ROOT / "web"
CUSTOM_SEARCH_JS = (WEB_DIR / "custom-search.js").read_text(encoding="utf-8")
CUSTOM_SEARCH_CSS = (WEB_DIR / "custom-search.css").read_text(encoding="utf-8")

OFFLINE_FILE_JS = r"""(function () {
  var data = window.__DOCSIFY_OFFLINE_DATA__;
  if (!data || !data.content) {
    return;
  }

  // file:// 下直接读内嵌内容；http(s) 下先走原生请求，失败（如服务器屏蔽 .md
  // 文件或部署缺文件）时回退到内嵌内容，保证站点拷贝到任意环境都能打开。
  var content = data.content || {};
  var NativeXHR = window.XMLHttpRequest;

  // 站点根目录（lib/ 的上一级）：页面可能在 html/ 子目录，内嵌数据的键统一以站点根为基准
  function siteBase() {
    var script = document.currentScript;
    var tags;
    var index;
    if (script && script.src) {
      try {
        return decodeURIComponent(new URL('../', script.src).pathname);
      } catch (error) { /* 回退到扫描 script 标签 */ }
    }
    tags = document.getElementsByTagName('script');
    for (index = tags.length - 1; index >= 0; index -= 1) {
      if (/offline-file\.js/.test(tags[index].src || '')) {
        try {
          return decodeURIComponent(new URL('../', tags[index].src).pathname);
        } catch (error) { /* 继续 */ }
      }
    }
    return decodeURIComponent(new URL('.', window.location.href).pathname);
  }

  var SITE_BASE = siteBase();

  function localKey(url) {
    var parsed;
    var path;
    try {
      parsed = new URL(String(url), window.location.href);
      if (parsed.origin !== new URL(window.location.href).origin) {
        return null;
      }
      path = decodeURIComponent(parsed.pathname);
    } catch (error) {
      return null;
    }
    if (path.indexOf(SITE_BASE) !== 0) {
      return null;
    }
    return path.slice(SITE_BASE.length).replace(/^\/+/, '');
  }

  function OfflineXHR() {
    this._listeners = {};
    this._native = null;
    this._key = null;
    this._mode = 'native';
    this._headers = {};
    this._aborted = false;
    this.readyState = 0;
    this.status = 0;
    this.statusText = '';
    this.response = null;
    this.responseText = '';
    this.responseType = '';
  }

  OfflineXHR.prototype.addEventListener = function (type, listener) {
    if (this._mode === 'native') {
      this._native.addEventListener(type, listener);
      return;
    }
    if (!this._listeners[type]) {
      this._listeners[type] = [];
    }
    this._listeners[type].push(listener);
  };

  OfflineXHR.prototype.removeEventListener = function (type, listener) {
    if (this._mode === 'native') {
      this._native.removeEventListener(type, listener);
      return;
    }
    this._listeners[type] = (this._listeners[type] || []).filter(function (item) {
      return item !== listener;
    });
  };

  OfflineXHR.prototype._emit = function (type) {
    var event = { type: type, target: this };
    (this._listeners[type] || []).slice().forEach(function (listener) {
      listener.call(this, event);
    }, this);
    if (typeof this['on' + type] === 'function') {
      this['on' + type].call(this, event);
    }
  };

  OfflineXHR.prototype._finish = function (status, statusText, text) {
    this.status = status;
    this.statusText = statusText;
    this.response = text;
    this.responseText = text;
    this.readyState = 4;
    this._emit('readystatechange');
    this._emit('load');
    this._emit('loadend');
  };

  OfflineXHR.prototype.open = function (method, url) {
    this._key = localKey(url);
    this._mode = this._key === null
      ? 'native'
      : (window.location.protocol === 'file:' ? 'embedded' : 'fallback');
    if (this._mode !== 'embedded') {
      this._native = new NativeXHR();
      this._native.open(method, url);
      return;
    }
    this._method = method;
    this._url = url;
    this.readyState = 1;
  };

  OfflineXHR.prototype.setRequestHeader = function (name, value) {
    if (this._mode === 'fallback') {
      this._headers[name] = value;
    } else if (this._mode === 'native') {
      this._native.setRequestHeader(name, value);
    }
  };

  OfflineXHR.prototype.getResponseHeader = function (name) {
    return this._mode !== 'embedded' && this._native ? this._native.getResponseHeader(name) : null;
  };

  OfflineXHR.prototype.send = function () {
    var self = this;
    if (this._mode === 'native') {
      this._native.send();
      return;
    }
    if (this._mode === 'embedded') {
      setTimeout(function () {
        var found;
        if (self._aborted) {
          return;
        }
        found = self._key !== null && Object.prototype.hasOwnProperty.call(content, self._key);
        self._finish(found ? 200 : 404, found ? 'OK' : 'Not Found', found ? content[self._key] : '');
      }, 0);
      return;
    }

    Object.keys(self._headers).forEach(function (name) {
      self._native.setRequestHeader(name, self._headers[name]);
    });
    self._native.addEventListener('load', function () {
      if (self._aborted) {
        return;
      }
      var status = self._native.status;
      if (status < 400) {
        self._finish(status, self._native.statusText, self._native.responseText);
        return;
      }
      if (Object.prototype.hasOwnProperty.call(content, self._key)) {
        self._finish(200, 'OK', content[self._key]);
        return;
      }
      self._finish(status, self._native.statusText, self._native.responseText);
    });
    self._native.addEventListener('error', function () {
      if (self._aborted) {
        return;
      }
      if (Object.prototype.hasOwnProperty.call(content, self._key)) {
        self._finish(200, 'OK', content[self._key]);
        return;
      }
      self._emit('error');
    });
    self._native.send();
  };

  OfflineXHR.prototype.abort = function () {
    this._aborted = true;
    if (this._mode !== 'embedded' && this._native) {
      this._native.abort();
    }
  };

  window.XMLHttpRequest = OfflineXHR;
}());
"""


def _download(url: str, dest: Path) -> bool:
    """下载到 .part 临时文件后原子替换，失败返回 False。"""
    tmp = dest.with_name(dest.name + ".part")
    try:
        with urllib.request.urlopen(url, timeout=30) as response, tmp.open("wb") as handle:
            shutil.copyfileobj(response, handle)
            expected = response.headers.get("Content-Length")
            if expected is not None and handle.tell() != int(expected):
                raise OSError(f"下载不完整: {handle.tell()}/{expected} 字节")
        tmp.replace(dest)
        return True
    except Exception as error:
        print(f"  [错误] 下载 {dest.name} 失败: {error} ({url})")
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass
        return False


def ensure_assets(offline=False) -> None:
    """确保 docs/lib 下离线依赖齐全：存在即复用，缺失才下载。"""
    LIB_DIR.mkdir(parents=True, exist_ok=True)
    missing = []
    for filename, url in ASSETS.items():
        dest = LIB_DIR / filename
        if dest.exists() and dest.stat().st_size > 0:
            print(f"  [复用] {filename}")
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        if not offline:
            print(f"  [下载] {filename} <- {url}")
        if offline or not _download(url, dest):
            missing.append(filename)
    if missing:
        raise BuildError(
            ("严格离线模式下缺少以下依赖:\n    - " if offline else "以下离线依赖缺失且下载失败:\n    - ")
            + "\n    - ".join(missing)
            + f"\n  请联网后重新运行，或将完整依赖复制到 {display_path(LIB_DIR)}/"
        )


def patch_docsify_file_router():
    """避免 Docsify 在 file:// 下用 location.replace 标准化 hash 路由。"""
    docsify_path = LIB_DIR / "docsify.min.js"
    if not docsify_path.exists():
        return

    source = docsify_path.read_text(encoding="utf-8", errors="ignore")
    banner = (
        "/*! docsify v4.13.1 | MIT License | https://github.com/docsifyjs/docsify\n"
        " *  本项目基于 docsify 构建并做了本地修改（file:// 路由兼容补丁）；\n"
        " *  第三方组件与许可见仓库根目录 THIRD-PARTY-NOTICES.md。\n"
        " */\n"
    )
    if not source.startswith("/*!"):
        docsify_path.write_text(banner + source, encoding="utf-8")
        source = banner + source
        print("  [修补] docsify.min.js 已写入版权/许可横幅")
    original = (
        'function N(e){var n=location.href.indexOf("#");'
        'location.replace(location.href.slice(0,0<=n?n:0)+"#"+e)}'
    )
    # 页面带 <base href="../"> 时，相对 "#/" 会被解析成站点根：必须切片到 href 末尾
    replacement = (
        'function N(e){if("file:"===location.protocol){'
        'if(location.hash!=="#"+e){'
        'location.hash=e}return}'
        'var n=location.href.indexOf("#");'
        'location.replace(location.href.slice(0,0<=n?n:location.href.length)+"#"+e)}'
    )
    new_branch = 'if("file:"===location.protocol){if(location.hash!=="#"+e){location.hash=e}return}'
    base_slice_old = 'location.replace(location.href.slice(0,0<=n?n:0)+"#"+e)'
    base_slice_new = 'location.replace(location.href.slice(0,0<=n?n:location.href.length)+"#"+e)'
    if new_branch in source:
        if base_slice_old in source:
            docsify_path.write_text(source.replace(base_slice_old, base_slice_new, 1), encoding="utf-8")
            print("  [修补] docsify.min.js 已修正 <base> 下的 hash 规范化")
        else:
            print("  [跳过] docsify.min.js 已包含 file:// 路由兼容")
        return
    if '"file:"===location.protocol' in source:
        old_replacement = (
            'function N(e){if("file:"===location.protocol){'
            'if(location.hash!=="#"+e){'
            'try{history.replaceState(null,"","#"+e)}catch(n){location.hash=e}}return}'
            'var n=location.href.indexOf("#");'
            'location.replace(location.href.slice(0,0<=n?n:0)+"#"+e)}'
        )
        if old_replacement in source:
            docsify_path.write_text(source.replace(old_replacement, replacement, 1), encoding="utf-8")
            print("  [修补] docsify.min.js 已更新 file:// hash 路由兼容")
        else:
            print("  [警告] Docsify 已有未知的 file:// 路由补丁，未覆盖")
        return
    if original not in source:
        print("  [警告] 未找到 Docsify hash 路由函数，无法添加 file:// 兼容")
        return

    docsify_path.write_text(source.replace(original, replacement, 1), encoding="utf-8")
    print("  [修补] docsify.min.js 已添加 file:// hash 路由兼容")


def patch_docsify_markdown_punctuation():
    """让内置 marked 在中文标点旁正确判定强调分隔符。"""
    path = LIB_DIR / "docsify.min.js"
    if not path.is_file():
        return
    source = path.read_text(encoding="utf-8")
    marker = '_punctuation:"'
    punctuation = '，。！？：；、（）【】《》〈〉「」『』“”‘’…—'
    if marker + punctuation not in source:
        if source.count(marker) != 1:
            print("  [警告] 未定位 Docsify 内置 marked 的标点表，跳过强调修补")
            return
        path.write_text(source.replace(marker, marker + punctuation), encoding="utf-8")


def patch_docsify_css():
    """移除主题 CSS 中的外部字体 @import，避免断网时请求 Google Fonts。"""
    css_path = LIB_DIR / "docsify.min.css"
    if not css_path.exists():
        return
    css = css_path.read_text(encoding="utf-8", errors="ignore")
    patched = re.sub(r'@import\s+url\([^)]*fonts\.googleapis[^)]*\);?', "", css)
    patched = re.sub(
        r'@import\s+(?:"|\')https?://[^"\']+(?:"|\');?', "", patched
    )
    if patched != css:
        css_path.write_text(patched, encoding="utf-8")
        print("  [修补] docsify.min.css 已移除外部字体 @import")
    else:
        print("  [跳过] docsify.min.css 无外部 @import")


def extract_autoloader_maps():
    """从 prism-autoloader.min.js 提取语言依赖表和别名表（与其内置逻辑保持一致）。"""
    autoloader_path = LIB_DIR / "prism-autoloader.min.js"
    if not autoloader_path.exists():
        return dict(FALLBACK_PRISM_DEPS), dict(FALLBACK_PRISM_ALIASES)

    def to_json(obj_text):
        return re.sub(r'([{,])([A-Za-z0-9_-]+):', r'\1"\2":', obj_text)

    try:
        text = autoloader_path.read_text(encoding="utf-8", errors="ignore")
        deps_start = text.index('={javascript:"clike"') + 1
        alias_start = text.index(",a={html:", deps_start) + 3
        end = text.index("},r={},s=\"components/\"", alias_start)
        deps = json.loads(to_json(text[deps_start:alias_start - 3]))
        aliases = json.loads(to_json(text[alias_start:end + 1]))
        return deps, aliases
    except (ValueError, json.JSONDecodeError) as e:
        print(f"  [警告] 解析 autoloader 依赖表失败({e})，使用兜底映射")
        return dict(FALLBACK_PRISM_DEPS), dict(FALLBACK_PRISM_ALIASES)


def collect_fence_languages(md_dir, md_files, contents=None) -> set:
    """扫描 docs/md 下的 Markdown，收集代码围栏中出现的语言名。"""
    langs = set()
    fence_re = re.compile(r"^[ \t]*(?:`{3,}|~{3,})[ \t]*([A-Za-z0-9_+#.-]+)", re.M)
    for rel in md_files:
        text = contents[rel] if contents is not None else (Path(md_dir) / rel).read_text(encoding="utf-8", errors="ignore")
        for match in fence_re.finditer(text):
            lang = match.group(1).lower()
            if lang in IGNORED_FENCE_LANGS or lang in PLAIN_FENCE_LANGS:
                continue
            langs.add(lang)
    return langs


def resolve_prism_languages(fence_langs, deps, aliases):
    """将围栏语言解析为组件名闭包（近似映射 + 别名归一化 + 依赖闭包）。"""
    def deps_of(name):
        raw = PRISM_EXTRA_DEPS.get(name, deps.get(name, []))
        return [raw] if isinstance(raw, str) else list(raw)

    resolved = set()
    pending = []
    for name in fence_langs:
        canonical = "batch" if name == "bat" else aliases.get(name, name)
        pending.append(PRISM_LANG_FALLBACK.get(canonical, canonical))
    while pending:
        name = pending.pop(0)
        if name in resolved or name in PRISM_CORE_LANGS:
            continue
        resolved.add(name)
        for dep in deps_of(name):
            if dep not in resolved:
                pending.append(dep)
    return resolved


def ensure_prism_components(md_dir, md_files, offline=False, contents=None) -> None:
    """按文档实际用到的语言准备 Prism 组件，缺失才下载，失败仅警告。"""
    fence_langs = collect_fence_languages(md_dir, md_files, contents)
    if not fence_langs:
        print("  [跳过] 未发现代码块语言，无需语言组件")
        return

    deps, aliases = extract_autoloader_maps()
    components = resolve_prism_languages(fence_langs, deps, aliases)
    components_dir = LIB_DIR / "components"
    components_dir.mkdir(parents=True, exist_ok=True)

    for name in sorted(components):
        dest = components_dir / f"prism-{name}.min.js"
        if dest.exists() and dest.stat().st_size > 0:
            print(f"  [复用] prism-{name}.min.js")
            continue
        if offline:
            print(f"  [警告] 离线模式缺少 prism-{name}.min.js，该语言暂不高亮；可从完整依赖目录复制")
            continue
        url = f"{PRISM_COMPONENTS_CDN}prism-{name}.min.js"
        print(f"  [下载] prism-{name}.min.js <- {url}")
        if not _download(url, dest):
            print(f"  [警告] prism-{name}.min.js 下载失败，该语言暂不高亮（联网后重跑可重试）")
    print("  Prism 语言组件处理完成。\n")


def generate_custom_search_assets():
    """生成自定义离线搜索资源。"""
    LIB_DIR.mkdir(parents=True, exist_ok=True)
    (LIB_DIR / "custom-search.js").write_text(CUSTOM_SEARCH_JS, encoding="utf-8")
    (LIB_DIR / "custom-search.css").write_text(CUSTOM_SEARCH_CSS, encoding="utf-8")
    for name in (
        "workspace.js",
        "home-repositories.js", "home.css", "home-search.js", "reference-code.js", "reference-code.css",
        "config-draft.js", "config-layout.js", "md2web-config.css",
        "workspace.css",
        "mermaid-init.js",
        "media-viewer.js",
        "packetdiag.js",
        "packetdiag-init.js",
        "page-export.js",
        "plot-playground.html",
        "text-find.js",
        "md-editor.js",
        "diff-view.js", "diff-view.css", "diff-worker.js",
        "math-init.js",
        "prism-init.js",
        "ai-retrieval.js",
        "ai-assistant.js",
        "ai-assistant.css",
        "sanitize.js",
        "auth.js",
        "auth.css",
        "settings.js",
        "settings.css",
        "folder-view.js",
    ):
        shutil.copyfile(WEB_DIR / name, LIB_DIR / name)
    print("  [生成] custom-search.* / workspace.* / mermaid-init.js / media-viewer.js / packetdiag* / page-export.js / plot-playground.html / text-find.js / md-editor.js / math-init.js / prism-init.js / ai-*.js|css / sanitize.js / auth.* / settings.*")


# Docsify 4.13.1 slugify 实际删除的标点集合（docsify.min.js 中的 En 正则），
# 中文标点（、：（）等）会被保留在 id 中，不能用“删除所有标点”近似。
DOCSIFY_SLUG_STRIP_RE = re.compile(
    "[\u2000-\u206F\u2E00-\u2E7F\\'\"!#$%&()*+,./:;<=>?@\\[\\]^`{|}~]"
)


def config_candidates():
    return [CONFIG_PATH] if CONFIG_PATH else [ROOT / 'config' / 'server.local.json', ROOT / 'config' / 'server.example.json']


def load_repositories():
    """读取 config/server.local.json 里的仓库映射（缺失时返回空列表）。

    返回 [{id, mount, url, group, read_only, allow_commit, sync_interval}]
    """
    candidates = config_candidates()
    for path in candidates:
        if not path.is_file():
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            continue
        items = raw.get("repositories") or []
        repos = []
        for index, item in enumerate(items):
            if not isinstance(item, dict):
                continue
            repo_id = str(item.get("id") or "").strip()
            mount = str(item.get("mount") or "").strip().strip("/")
            # 与 server/config.py 一致：只填文件夹名时规范为 md/<文件夹>
            if mount and mount != "md" and not mount.startswith("md/"):
                mount = "md/" + mount
            if not repo_id or not mount:
                continue
            repos.append({
                "id": repo_id,
                "display_name": str(item.get('displayName') or repo_id),
                "entry_slug": str(item.get('entrySlug') or repo_id),
                "mount": mount,
                "url": str(item.get("url") or "").strip(),
                "source_mode": str(item.get("sourceMode", item.get("source_mode", "svn")) or "svn").strip().lower(),
                "link_target": str(item.get("linkTarget", item.get("link_target", "")) or "").strip(),
                "group": str(item.get("group") or item.get("credential_group") or "默认").strip() or "默认",
                "read_only": bool(item.get("readOnly", False)),
                "allow_commit": bool(item.get("allowCommit", True)),
                "sync_interval": item.get("syncIntervalSeconds"),
            })
        folder_groups = raw.get("folderGroups") if isinstance(raw.get("folderGroups"), dict) else {}
        for repo in repos:
            override = folder_groups.get(repo["mount"])
            if override and str(override).strip():
                repo["group"] = str(override).strip()
        for repo in repos:
            sub = mount_subpath(repo["mount"])
            probe = folder_sources.describe(MD_DIR / sub) if sub else {"linkExists": False}
            repo["link_exists"] = bool(probe.get("linkExists", False))
        if repos or items == []:
            return repos
    return []


def mount_subpath(mount):
    """把 md/<子目录> 归一为 <子目录>（去掉开头的 md/）。"""
    value = str(mount or "").strip().strip("/")
    if value.startswith("md/"):
        value = value[3:]
    return value.strip("/")


def repo_for_route(route, repos):
    """按目录段最长前缀匹配文档所属仓库；返回 (repo, 相对仓库的路径) 或 (None, route)。"""
    rel = str(route or "").strip().lstrip("/")
    if rel.startswith("md/"):
        rel = rel[3:]
    best = None
    best_sub = ""
    for repo in repos or []:
        sub = mount_subpath(repo["mount"])
        if not sub:
            continue
        if rel == sub or rel.startswith(sub + "/"):
            if len(sub) > len(best_sub):
                best = repo
                best_sub = sub
    if best is None:
        return None, rel
    relative = rel[len(best_sub):].lstrip("/")
    return best, relative


def repo_page_name(repo_id):
    """每个仓库一个入口页：index_<仓库名>.html（保留中文等 CJK 字符，其余换成 -）。"""
    safe = re.sub("[^0-9A-Za-z._\\-㐀-䶿一-鿿]+", "-",
                  str(repo_id or "")).strip("-") or "repo"
    return "index_" + safe + ".html"


def repo_home_name(repo_id):
    """空仓库的入口页占位首页：html/_home_<仓库名>.md（避免 docsify 404）。"""
    return "_home_" + repo_page_name(repo_id)[len("index_"):-len(".html")] + ".md"


def write_empty_repo_home(repo):
    """为空仓库生成占位首页，folder-view 可用时会被「新建文档」空状态替换。"""
    name = repo_home_name(repo["id"])
    text = (
        "# " + str(repo["id"]) + "\n\n"
        "该文件夹还没有文档。\n\n"
        "- 进入本入口页后，点正文中的「新建文档」即可创建第一篇文档；\n"
        "- 若页面提示目录尚未创建，请在仓库配置页保存一次（会自动创建目录）后重建站点。\n"
    )
    if not repo.get("read_only") and repo.get("allow_commit", True):
        mount = html.escape(str(repo["mount"]), quote=True)
        text += ('\n<p>登录认证编辑服务后可继续创建内容：</p>\n'
                 '<div class="folder-view-empty-actions">'
                 '<button type="button" data-folder-action="new-document" data-path="' + mount
                 + '">新建文档</button> '
                 '<button type="button" data-folder-action="new-folder" data-path="' + mount
                 + '">新建文件夹</button></div>\n')
    (HTML_DIR / name).write_text(text, encoding="utf-8")
    return HTML_PREFIX + name


IMAGE_SUFFIXES = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}


def human_size(num):
    """人类可读的文件大小（B/KB/MB/GB）。"""
    value = float(num or 0)
    for unit in ("B", "KB", "MB", "GB"):
        if value < 1024 or unit == "GB":
            return "%d B" % int(value) if unit == "B" else "%.1f %s" % (value, unit)
        value /= 1024
    return "%.1f GB" % value


def list_images(directory):
    """目录下直接包含的图片文件（跳过隐藏文件与子目录），按名称排序。"""
    try:
        names = sorted(os.listdir(str(directory)))
    except OSError:
        return []
    result = []
    for name in names:
        if name.startswith(".") or Path(name).suffix.lower() not in IMAGE_SUFFIXES:
            continue
        if (Path(directory) / name).is_file():
            result.append(name)
    return result


def _jpeg_size(data):
    index = 2
    while index + 9 < len(data):
        if data[index] != 0xFF:
            index += 1
            continue
        marker = data[index + 1]
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            index += 2
            continue
        if marker in (0xD9, 0xDA):
            break
        length = data[index + 2] * 256 + data[index + 3]
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height = data[index + 5] * 256 + data[index + 6]
            width = data[index + 7] * 256 + data[index + 8]
            return (width, height)
        index += 2 + length
    return None


def _webp_size(data):
    fmt = data[12:16]
    if fmt == b"VP8X" and len(data) >= 30:
        width = 1 + (data[24] | (data[25] << 8) | (data[26] << 16))
        height = 1 + (data[27] | (data[28] << 8) | (data[29] << 16))
        return (width, height)
    if fmt == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
        width = (data[26] | (data[27] << 8)) & 0x3FFF
        height = (data[28] | (data[29] << 8)) & 0x3FFF
        return (width, height)
    if fmt == b"VP8L" and len(data) >= 25:
        bits = data[21] | (data[22] << 8) | (data[23] << 16) | (data[24] << 24)
        return ((bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1)
    return None


def read_image_size(path):
    """尽力从文件头解析图片宽高（仅标准库）；失败返回 None。"""
    try:
        with open(str(path), "rb") as handle:
            head = handle.read(131072)
    except OSError:
        return None
    try:
        if head[:8] == b"\x89PNG\r\n\x1a\n" and len(head) >= 24:
            return struct.unpack(">II", head[16:24])
        if head[:6] in (b"GIF87a", b"GIF89a") and len(head) >= 10:
            return struct.unpack("<HH", head[6:10])
        if head[:2] == b"BM" and len(head) >= 26:
            return struct.unpack("<II", head[18:26])
        if head[:2] == b"\xff\xd8":
            return _jpeg_size(head)
        if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
            return _webp_size(head)
    except (struct.error, IndexError):
        return None
    return None


def folder_page_names(directories, repos=None):
    """先保留所有仓库固定入口，再为普通子目录分配不区分大小写的唯一名称。"""
    ordered = sorted(set(str(rel) for rel in directories), key=lambda rel: (rel.count('/'), rel))
    repo_by_sub = {}
    taken = {'index_all.html'}
    for repo in repos or []:
        name = repo_page_name(repo['id'])
        if name.casefold() in taken:
            raise BuildError('仓库入口页名称冲突：' + name)
        taken.add(name.casefold())
        sub = mount_subpath(repo['mount'])
        if sub:
            repo_by_sub[sub] = repo
    pages = {}
    for rel in ordered:
        parts = [part for part in rel.split('/') if part]
        if not parts:
            continue
        if rel in repo_by_sub:
            pages[rel] = repo_page_name(repo_by_sub[rel]['id'])
            continue
        owner = None
        for sub, repo in repo_by_sub.items():
            sub_parts = sub.split('/')
            if parts[:len(sub_parts)] == sub_parts and (owner is None or len(sub_parts) > owner[0]):
                owner = (len(sub_parts), repo)
        base = ([owner[1]['id']] + parts[owner[0]:]) if owner else parts
        name = repo_page_name('_'.join(base))
        stem = name[:-len('.html')]
        counter = 2
        while name.casefold() in taken:
            name = stem + '-' + str(counter) + '.html'
            counter += 1
        pages[rel] = name
        taken.add(name.casefold())
    return pages


def folder_page_map(directories, repos):
    """rel → 入口页文件名：顶层仓库用 index_<仓库ID>.html，子文件夹用 index_<仓库名>_<子文件夹>.html。"""
    return folder_page_names(directories, repos)


def folder_extras_for(md_dirs, pages, sub):
    """某仓库（mount 子路径 sub）下子文件夹入口页需要的离线附加页面：专属侧栏与占位首页。"""
    extras = []
    for rel in md_dirs or []:
        if "/" not in rel or not (rel == sub or rel.startswith(str(sub) + "/")):
            continue
        slug = pages[rel][len("index_"):-len(".html")]
        sidebar = "_sidebar_" + slug + ".md"
        if (HTML_DIR / sidebar).is_file():
            extras.append(HTML_PREFIX + sidebar)
        home = "_home_" + slug + ".md"
        if (HTML_DIR / home).is_file():
            extras.append(HTML_PREFIX + home)
    return extras


def image_gallery_markdown(rel, images):
    """全图片文件夹的画廊首页：缩略图 + 名称/大小/尺寸。"""
    name = rel.split("/")[-1]
    lines = ["# " + name, "", "共 %d 张图片。" % len(images), "", '<div class="workspace-image-grid">']
    for filename in images:
        target = MD_DIR / rel / filename
        source = urllib.parse.quote("md/" + rel + "/" + filename, safe="/")
        meta = []
        try:
            meta.append(human_size(target.stat().st_size))
        except OSError:
            pass
        dims = read_image_size(target)
        if dims:
            meta.append("%d×%d" % dims)
        lines.append(
            '<figure class="workspace-image-card">'
            '<img src="' + source + '" alt="' + html.escape(filename, quote=True) + '" loading="lazy">'
            '<figcaption><span class="workspace-image-name">' + html.escape(filename) + '</span>'
            '<span class="workspace-image-meta">' + html.escape(" · ".join(meta)) + '</span>'
            '</figcaption></figure>'
        )
    lines += ["</div>", ""]
    return "\n".join(lines)


def write_folder_home(rel, page, has_documents, images, repo):
    """为文件夹入口页生成占位首页：全图片显示画廊，否则显示空状态/新建入口。"""
    if images and not has_documents:
        text = image_gallery_markdown(rel, images)
    else:
        mount = html.escape("md/" + rel, quote=True)
        text = ("# " + rel.split("/")[-1] + "\n\n该文件夹还没有文档。\n")
        if repo and not repo.get("read_only") and repo.get("allow_commit", True):
            text += ('\n<p>登录认证编辑服务后可继续创建内容：</p>\n'
                     '<div class="folder-view-empty-actions">'
                     '<button type="button" data-folder-action="new-document" data-path="' + mount
                     + '">新建文档</button> '
                     '<button type="button" data-folder-action="new-folder" data-path="' + mount
                     + '">新建文件夹</button></div>\n')
    name = "_home_" + page[len("index_"):-len(".html")] + ".md"
    (HTML_DIR / name).write_text(text, encoding="utf-8")
    return HTML_PREFIX + name


def load_all_repos():
    """仓库列表 = 配置的仓库 + 未配置文件夹的自动入口页（本地模式默认页）。"""
    repos = load_repositories()
    auto = auto_folder_repos(repos)
    if auto:
        print("  [提示] 未配置仓库的文件夹将生成入口页：%s" % "、".join(item["id"] for item in auto))
    return repos + auto


def first_level_folders():
    """docs/md 下的一级文件夹名（含失效链接，不含隐藏目录与回收站）。"""
    if not MD_DIR.is_dir():
        return []
    names = []
    for name in sorted(os.listdir(str(MD_DIR))):
        if name.startswith(".") or name == "回收站":
            continue
        path = MD_DIR / name
        if path.is_dir() or folder_sources.is_directory_link(path):
            names.append(name)
    return names


def load_folder_groups():
    """读取 folderGroups（md/<文件夹> → 分组），供未配置 SVN 的文件夹也参与分组。"""
    candidates = config_candidates()
    for path in candidates:
        if not path.is_file():
            continue
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (ValueError, OSError):
            continue
        groups = raw.get("folderGroups")
        if isinstance(groups, dict):
            return {str(key): str(value) for key, value in groups.items() if str(value).strip()}
        return {}
    return {}


def auto_folder_repos(repos):
    """未配置仓库的一级文件夹：自动生成入口页（本地模式默认页）。

    返回的条目与 load_repositories() 结构一致，额外带 auto=True。
    """
    groups = load_folder_groups()
    configured = set()
    for repo in repos:
        sub = mount_subpath(repo["mount"])
        if sub:
            configured.add(sub.split("/")[0])
    reserved = {"index.html", "index_all.html", "md2web_config.html"}
    auto = []
    for name in first_level_folders():
        if name in configured:
            continue
        if repo_page_name(name) in reserved:
            continue
        info = folder_sources.describe(MD_DIR / name)
        auto.append({
            "id": name,
            "mount": "md/" + name,
            "url": "",
            "source_mode": info.get("sourceMode", "local"),
            "link_target": info.get("linkTarget", ""),
            "link_exists": bool(info.get("linkExists", False)),
            "group": groups.get("md/" + name, "默认"),
            "read_only": info.get("sourceMode") == "symlink",
            "allow_commit": info.get("sourceMode") != "symlink",
            "sync_interval": None,
            "auto": True,
        })
    return auto


def files_for_mount(md_files, mount):
    sub = mount_subpath(mount)
    if not sub:
        return []
    return [rel for rel in md_files if rel == sub or rel.startswith(sub + "/")]


def dirs_for_mount(md_dirs, mount):
    """挂载目录内的子目录（与 files_for_mount 同形：相对 docs/md 的 posix 路径）。"""
    return files_for_mount(md_dirs, mount)


# 左侧导航展示真实目录，但这些目录只放附件/回收站，不进入导航
SIDEBAR_IGNORED_DIRS = {"images", "附件", "回收站"}


def scan_directories(md_dir):
    """列出 docs/md 下的真实目录（相对 md 的 posix 路径），跳过隐藏目录与附件/回收站目录。

    空文件夹也要出现在左侧导航里，方便在新建的子文件夹中继续新建文档。
    """
    root = Path(os.path.abspath(str(md_dir)))
    directories = []
    if not root.is_dir():
        return directories
    for candidate in folder_sources.walk_paths(root):
        path = Path(candidate)
        if not path.is_dir():
            continue
        try:
            relative = path.relative_to(root)
        except ValueError:
            continue
        if any(part in SIDEBAR_IGNORED_DIRS for part in relative.parts):
            continue
        directories.append(relative.as_posix())
    directories.sort()
    return directories


def _slugify_heading(text: str, seen: dict) -> str:
    """精确复刻 Docsify 4.13.1 的 slugify，保证搜索锚点与页面标题 id 一致。

    seen 为单页重复计数器，同名标题依次追加 -1、-2 后缀（与 docsify 一致）。
    """
    text = re.sub(r"<!--.*?-->", "", text)
    text = re.sub(r"\{docsify-ignore(?:-all)?\}", "", text)
    text = text.strip()
    # Marked escapes literal quotes before Docsify receives heading text;
    # slugify then removes '&', ';' but keeps the entity name (e.g. quot).
    text = text.replace('"', "&quot;").replace("'", "&#39;")
    text = re.sub(r"[A-Z]+", lambda match: match.group(0).lower(), text)
    text = re.sub(r"<[^>]+>", "", text)
    text = DOCSIFY_SLUG_STRIP_RE.sub("", text)
    text = re.sub(r"\s", "-", text)
    text = re.sub(r"-+", "-", text)
    text = re.sub(r"^([0-9])", r"_\1", text)
    count = seen[text] + 1 if text in seen else 0
    seen[text] = count
    return f"{text}-{count}" if count else text


def build_page_index(route_path: str, content: str, depth: int, page_title: str = None) -> dict:
    """为单个页面构建 Docsify 搜索索引结构。"""
    index = {}
    heading_re = re.compile(r"^(#{1,6})\s+(.+)$")
    fence_re = re.compile(r"^(`{3,}|~{3,})")
    seen = {}
    in_fence = False
    fence_char = ""
    fence_length = 0
    default_title = route_path.split("/")[-1].replace(".md", "") or "Home Page"
    page_title = page_title or (DEFAULT_TITLE if route_path == "/" else default_title)
    current_title = default_title
    current_slug = route_path
    current_body = []
    saw_heading = False

    def make_entry(slug: str, title: str, body: str) -> dict:
        return {
            "slug": slug,
            "title": title,
            "body": body,
            "route": route_path,
            "pageTitle": page_title,
            "headingTitle": title,
        }

    def flush_section():
        nonlocal current_body
        body = "\n".join(current_body).strip()
        if current_slug not in index or body:
            index[current_slug] = make_entry(current_slug, current_title, body)
        current_body = []

    for line in content.splitlines():
        # 代码属于可搜索正文，但其中的 # 注释不能成为标题。
        fence_match = fence_re.match(line.lstrip())
        if fence_match:
            marker_char = fence_match.group(1)[0]
            marker_length = len(fence_match.group(1))
            tail = line.lstrip()[marker_length:]
            if (in_fence and marker_char == fence_char
                    and marker_length >= fence_length and not tail.strip()):
                in_fence = False
                fence_char = ""
            elif not in_fence:
                in_fence = True
                fence_char = marker_char
                fence_length = marker_length
            else:
                current_body.append(line)
            continue
        if in_fence:
            current_body.append(line)
            continue

        match = heading_re.match(line)
        if match:
            heading_id = _slugify_heading(match.group(2).strip(), seen)
            if len(match.group(1)) > depth:
                # 超出索引深度的标题仅同步重复计数，正文保留原文以便搜索
                current_body.append(line)
                continue
            if current_body or saw_heading:
                flush_section()
            saw_heading = True
            current_title = match.group(2).strip()
            current_slug = (
                f"{route_path}?id={heading_id}" if heading_id else route_path
            )
            continue
        current_body.append(line)

    flush_section()

    if not saw_heading and route_path not in index:
        title = "Home Page" if route_path == "/" else default_title
        index[route_path] = make_entry(route_path, title, content.strip())

    return index


def generate_search_index(md_files, title=DEFAULT_TITLE, depth=SEARCH_DEPTH, path=None, repos=None, include_readme=True, site=None, contents=None):
    """在构建时生成 search-index.json，避免浏览器 localStorage 配额限制。"""
    index = {}
    readme = HTML_DIR / "README.md"
    if include_readme and readme.exists():
        index["/"] = build_page_index("/", read_markdown(readme), depth, title)

    for rel in md_files:
        route = f"/md/{rel}"
        index[route] = build_page_index(
            route, contents[rel] if contents is not None else read_markdown(MD_DIR / rel), depth, Path(rel).stem
        )
        entry = index[route]
        if repos:
            repo, _ = repo_for_route(route, repos)
        else:
            repo = None
        entry['site'] = site or (HTML_PREFIX + repo_page_name(repo['id']) if repo else HTML_PREFIX + 'index_all.html')

    index_path = Path(path) if path else (HTML_DIR / "search-index.json")
    index_path.parent.mkdir(parents=True, exist_ok=True)
    index_path.write_text(
        json.dumps(index, ensure_ascii=False, separators=(",", ":")),
        encoding="utf-8",
    )
    size_mb = index_path.stat().st_size / (1024 * 1024)
    print(f"  [生成] {index_path.name} ({len(index)} 页, {size_mb:.1f} MB)")


def generate_offline_data(md_files, path=None, search_index_path=None, sidebar="_sidebar.md", include_readme=True,
                          homepage=None, contents=None, extra_pages=()):
    """内嵌 Markdown 和搜索索引，使 file:// 直接打开时绕过 XHR/fetch 限制。"""
    LIB_DIR.mkdir(parents=True, exist_ok=True)
    content = {}
    names = ([HTML_PREFIX + "README.md"] if include_readme else []) + [sidebar]
    if homepage:
        names.append(homepage)
    names.extend(extra_pages)
    for name in names:
        item = DOCS_DIR / name
        if item.exists():
            content[name] = read_markdown(item)
    for rel in md_files:
        content[f"md/{rel}"] = contents[rel] if contents is not None else read_markdown(MD_DIR / rel)

    search_index = {}
    index_path = Path(search_index_path) if search_index_path else (HTML_DIR / "search-index.json")
    if index_path.exists():
        search_index = json.loads(index_path.read_text(encoding="utf-8"))

    payload = {"content": content, "searchIndex": search_index}
    data_path = Path(path) if path else (LIB_DIR / "offline-data.js")
    data_path.write_text(
        "window.__DOCSIFY_OFFLINE_DATA__ = "
        + json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        + ";\n",
        encoding="utf-8",
    )
    (LIB_DIR / "offline-file.js").write_text(OFFLINE_FILE_JS, encoding="utf-8")
    size_mb = data_path.stat().st_size / (1024 * 1024)
    print(f"  [生成] offline-data.js / offline-file.js ({size_mb:.1f} MB)")


def build_doc_tree(rel_paths, dir_paths=()):
    """把相对路径列表构造成 {files, dirs} 嵌套树；dir_paths 用于保留空文件夹。"""
    root = {"files": [], "dirs": {}}
    for rel in dir_paths:
        node = root
        for part in str(rel).split("/"):
            if not part:
                continue
            node = node["dirs"].setdefault(part, {"files": [], "dirs": {}})
    for rel in rel_paths:
        parts = rel.split("/")
        node = root
        for part in parts[:-1]:
            node = node["dirs"].setdefault(part, {"files": [], "dirs": {}})
        node["files"].append(parts[-1])
    return root


def markdown_link_path(route):
    """编码会破坏 Markdown 链接的路径字符，保留可读的中文与目录分隔符。"""
    return re.sub(r'[\s()%?#\[\]<>"\\]',
                  lambda match: urllib.parse.quote(match.group(0), safe=''), route)


def render_doc_tree(node, route_prefix, indent, lines, link, preserve_folders=False, dir_link=None):
    """递归渲染；站点保留目录身份，默认保留旧调用的折叠行为。

    dir_link(name) 返回一级目录的链接（如仓库入口页）；返回空则不生成链接。
    分组标签一律带 data-folder（md 下的目录路径），供左侧导航右键菜单精确定位目录。
    """
    for name in sorted(node["dirs"]):
        child = node["dirs"][name]
        child_files = child["files"]
        if not preserve_folders and len(child_files) == 1 and not child["dirs"]:
            filename = child_files[0]
            lines.append(
                f"{indent}- [{Path(filename).stem}]"
                f"({markdown_link_path(link(route_prefix + '/' + name + '/' + filename))})"
            )
            continue
        folder = (route_prefix + "/" + name).strip("/")
        label = f"**{html.escape(name)}**"
        target = dir_link(folder) if dir_link else ""
        if target:
            # 原始 HTML 锚点：Markdown 链接会被 docsify 重写成 hash 路由
            lines.append(
                f'{indent}- <a class="sidebar-group-link" href="{html.escape(target, quote=True)}"'
                f' data-folder="{html.escape(folder, quote=True)}">{label}</a>'
            )
        else:
            lines.append(
                f'{indent}- <span class="sidebar-group-name"'
                f' data-folder="{html.escape(folder, quote=True)}">{label}</span>'
            )
        render_doc_tree(child, route_prefix + "/" + name, indent + "  ", lines, link, preserve_folders, dir_link)
    for filename in sorted(node["files"]):
        lines.append(
            f"{indent}- [{html.escape(Path(filename).stem)}]({markdown_link_path(link(route_prefix + '/' + filename))})"
        )


def generate_sidebar(md_files, path=None, heading="目录", link_first_level=False, top_link="", dir_paths=(),
                     folder_pages=None):
    """生成 _sidebar.md 侧边栏文件。

    folder_pages 为 {md 下相对目录: 入口页文件名}，用于把所有文件夹（含子文件夹）
    链接到各自的 index_<文件夹>.html；缺失时回退到 top_link / link_first_level 规则。
    dir_paths 为 docs/md 下的真实目录，用于把空文件夹也显示在左侧导航里。
    """
    # 侧栏第一行固定为「所有文档」，链接回全部文档合并视图
    lines = ['- <a class="sidebar-group-link" href="' + HTML_PREFIX
             + 'index_all.html" data-folder="md">**所有文档**</a>']
    tree = build_doc_tree(md_files, dir_paths)
    pages = folder_pages or {}

    def dir_link(folder):
        rel = folder[len("md/"):] if folder.startswith("md/") else folder
        page = pages.get(rel)
        if page:
            return HTML_PREFIX + page
        if top_link:
            return top_link
        if link_first_level:
            return HTML_PREFIX + repo_page_name(rel.split("/")[0])
        return ""

    render_doc_tree(tree, "/md", "  ", lines, lambda route: route, preserve_folders=True, dir_link=dir_link)

    sidebar_path = Path(path) if path else (HTML_DIR / "_sidebar.md")
    sidebar_path.parent.mkdir(parents=True, exist_ok=True)
    sidebar_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"  [生成] _sidebar.md ({len(lines) - 1} 项)")


def generate_readme(md_files, title=DEFAULT_TITLE, path=None, repos=None):
    """生成 README.md 作为首页索引"""
    folders = {str(parent) for rel in md_files for parent in Path(rel).parents if str(parent) != "."}
    lines = [f"# {html.escape(title)}", "", '<div class="workspace-home">',
             '<p class="workspace-eyebrow">ENGINEERING KNOWLEDGE BASE</p>',
             '<p class="workspace-intro">从目录浏览，或直接搜索文件、命令与技术细节。</p>',
             f'<div class="workspace-stats"><span>{len(md_files)} 篇文档</span><span>{len(folders)} 个文件夹</span><span>离线可用</span></div>',
             '</div>', "", "## 文件夹", "", '<div class="workspace-folder-grid">']
    groups = {}
    for rel in md_files:
        group = rel.split("/")[0] if "/" in rel else ""
        groups.setdefault(group, []).append(rel)
    for group, files in sorted(groups.items()):
        first = sorted(files)[0]
        route = "#/md/" + quote(first, safe="/")
        label = html.escape(group or "根目录")
        preview = " · ".join(html.escape(Path(rel).stem) for rel in sorted(files)[:3])
        lines.extend([
            f'<a class="workspace-folder-card" href="{route}">',
            f'<span class="workspace-folder-count">{len(files)} 篇文档</span>',
            f'<h3>{label}</h3>',
            f'<span class="workspace-folder-preview">{preview}</span>', '</a>',
        ])
    lines.extend(['</div>', '', '## 快速查阅', '',
                  '- **Ctrl/Cmd + K** 或 **/**：全文搜索；**Ctrl/Cmd + P**：按文件名或路径打开。',
                  '- 在搜索框下选择文件夹或当前文档缩小范围，多词同时匹配；`"exact phrase"` 精确短语，`-排除词` 排除内容。',
                  '- 阅读搜索结果后用 **F3 / Shift+F3** 跳转命中；**Esc** 关闭搜索或退出命中阅读。',
                  '- 侧栏筛选文件名与路径，使用「定位当前」返回当前文件；拖动侧栏边缘调整宽度。',
                  '- 阅读区右上角「下载本页」可把当前文档导出为独立 HTML（样式内联、图片与图形内嵌）。',
                  '', '## 绘图工具', '',
                  '- [绘图语法示例](md/使用说明/绘图示例.md)：Mermaid 与 PacketDiag 的语法与示例。',
                  '- <a href="lib/plot-playground.html" target="_blank" rel="noopener">绘图在线预览</a>：编辑语法实时预览，可下载 SVG / PNG。',
                  '', '## 离线维护', '',
                  '直接双击 `index.html` 即可查阅，分发时复制整个 `docs/` 文件夹。源文档放在 `docs/md/`，可以按项目、模块建立多层目录。', '',
                  '新增、删除或编辑文档后运行 `python setup_docsify.py`，再刷新页面。页面「重读索引」只更新已知文档或当前内嵌快照，不扫描磁盘新增文件。依赖齐全时构建不联网。', '',
                  '<details class="workspace-all-docs">', '<summary>完整文档索引</summary>', '', '## 文档列表', ''])
    tree = build_doc_tree(md_files)
    render_doc_tree(tree, "md", "", lines, lambda route: route, preserve_folders=True)
    lines.extend(['', '</details>', ''])

    if repos:
        lines = [f"# {title}", "", "按分组浏览各文档文件夹（每个文件夹一个入口页）：", ""]
        groups = {}
        for repo in repos:
            groups.setdefault(repo["group"], []).append(repo)
        for group in sorted(groups):
            lines.append(f"## {group}")
            lines.append("")
            for repo in groups[group]:
                source_mode = repo.get("source_mode", "svn")
                labels = {"svn": "SVN 库", "symlink": "↗ 软链接", "local": "本地文件夹"}
                flags = ["来源：" + labels.get(source_mode, "SVN 库")]
                if source_mode == "symlink":
                    flags.append("→ " + (repo.get("link_target") or "目标未配置"))
                    if not repo.get("link_exists", True):
                        flags.append("链接失效")
                if repo.get("read_only"):
                    flags.append("只读")
                if not repo.get("allow_commit", True):
                    flags.append("禁止合入")
                suffix = "（" + "、".join(flags) + "）"
                page = HTML_PREFIX + repo_page_name(repo["id"])
                lines.append(f'- <a href="{page}">{repo["id"]}</a> · `{repo["mount"]}`{suffix}')
            lines.append("")
        lines += ["## 其他", "", f"- [全部文档（合并视图）]({HTML_PREFIX}index_all.html)", ""]
        readme_path = Path(path) if path else (HTML_DIR / "README.md")
        readme_path.parent.mkdir(parents=True, exist_ok=True)
        readme_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print("  [生成] README.md（分组总览）")
        return

    readme_path = Path(path) if path else (HTML_DIR / "README.md")
    readme_path.parent.mkdir(parents=True, exist_ok=True)
    readme_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print("  [生成] README.md (首页索引)")


def version_asset_urls(html_text, docs_dir=None):
    """给本地 lib/*.js|css 引用加内容版本号（?v=<sha1 前 10 位>），避免浏览器缓存旧脚本。"""
    def replace(match):
        prefix, path, suffix = match.group(1), match.group(2), match.group(3)
        candidate = (Path(docs_dir) if docs_dir else DOCS_DIR) / path
        if not candidate.is_file():
            return match.group(0)
        digest = hashlib.sha1(candidate.read_bytes()).hexdigest()[:10]
        return prefix + path + "?v=" + digest + suffix

    return re.sub(r'(src="|href=")(lib/[^"?]+\.(?:js|css))(")', replace, html_text)


def generate_index_html(title=DEFAULT_TITLE, path=None, page_name="index.html", site_name=None,
                         sidebar="_sidebar.md", search_index="search-index.json",
                         offline_data="lib/offline-data.js", homepage=None,
                         read_only=False, allow_commit=True, repo=None, repos=None,
                         route_sidebar=False, home_link=None, in_html_dir=None, recycle_mount=None):
    """生成 index.html"""
    prism_lang_map_js = json.dumps(PRISM_LANG_FALLBACK, ensure_ascii=False)
    title_html = html.escape(title)
    title_js = json.dumps(title, ensure_ascii=False).replace("<", "\\u003c")
    name_js = json.dumps(site_name or title, ensure_ascii=False).replace("<", "\\u003c")
    index_path = Path(path) if path else (DOCS_DIR / "index.html")
    if in_html_dir is None:
        in_html_dir = index_path.parent.resolve() == HTML_DIR.resolve()
    sidebar_path = "/" + str(sidebar).lstrip("/")
    search_index_path = (HTML_PREFIX if in_html_dir else "") + str(search_index).lstrip("/")
    offline_data_path = str(offline_data)
    base_href = HTML_BASE if in_html_dir else ""
    base_tag = f'  <base href="{base_href}">\n' if base_href else ""
    base_path_js = json.dumps(DOCSIFY_BASE_PATH if in_html_dir else "")
    sidebar_file = (HTML_PREFIX + sidebar_path.lstrip("/")) if in_html_dir else sidebar_path
    route_sidebar_js = "true" if route_sidebar else "false"
    folder_view_js = "true" if route_sidebar else "false"
    home_link_js = json.dumps(home_link or "index.html", ensure_ascii=False)
    repo_list_js = json.dumps([
        {"id": item["id"], "sub": mount_subpath(item["mount"]),
         "sidebar": f"_sidebar_{item['id']}.md", "mount": item["mount"],
         "url": item.get("url", ""), "sourceMode": item.get("source_mode", "svn"),
         "linkTarget": item.get("link_target", ""), "linkExists": bool(item.get("link_exists", False))}
        for item in (repos or [])
    ], ensure_ascii=False).replace("<", "\\u003c")
    homepage_js = json.dumps(str(homepage), ensure_ascii=False) if homepage else "false"
    read_only_js = "true" if read_only else "false"
    allow_commit_js = "true" if allow_commit else "false"
    repo_js = json.dumps(repo or {}, ensure_ascii=False).replace("<", "\\u003c")
    recycle_mount = recycle_mount or ((repo or {}).get("mount") if repo and not (repo or {}).get("all") else "md")
    recycle_href = HTML_PREFIX + "md2web_recycle.html?mount=" + urllib.parse.quote(str(recycle_mount or "md"), safe="")
    html_text = f"""<!DOCTYPE html>
<!-- 基于 docsify 4.13.1（MIT，https://github.com/docsifyjs/docsify）构建，含本地修改；
     第三方组件与许可见 THIRD-PARTY-NOTICES.md -->
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
{base_tag}  <title>{title_html}</title>
  <link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%231f6feb'/%3E%3Cpath d='M9 8.5h14v2.6H9zm0 6h14v2.6H9zm0 6h9v2.6H9z' fill='%23fff'/%3E%3C/svg%3E">
  <link rel="stylesheet" href="lib/prism.min.css">
  <link rel="stylesheet" href="lib/katex/katex.min.css">
  <link rel="stylesheet" href="lib/docsify.min.css">
  <link rel="stylesheet" href="lib/custom-search.css">
  <link rel="stylesheet" href="lib/workspace.css">
  <link rel="stylesheet" href="lib/ai-assistant.css">
  <link rel="stylesheet" href="lib/auth.css">
  <link rel="stylesheet" href="lib/settings.css">
  <style>.md2web-page-tools{{position:fixed;right:18px;top:14px;z-index:20}}.md2web-page-tools a{{background:#fff;border:1px solid #d5dee8;border-radius:6px;color:#1f6feb;font-size:13px;padding:6px 10px;text-decoration:none}}</style>
</head>
<body>
  <script src="{offline_data_path}"></script>
  <script src="lib/offline-file.js"></script>
  <nav class="md2web-page-tools"><a href="{html.escape(recycle_href, quote=True)}">回收站</a></nav>
  <div id="app">加载中...</div>
  <script>
    window.$docsify = {{
      name: {name_js},
      repo: '',
      loadSidebar: true,
      alias: {{
        '/_sidebar.md': '{sidebar_file}',
        '/.*/_sidebar.md': '{sidebar_file}',
      }},
      homepage: {homepage_js},
      coverpage: false,
      routeSidebar: {route_sidebar_js},
      folderView: {folder_view_js},
      homeLink: {home_link_js},
      basePath: {base_path_js},
      relativePath: {route_sidebar_js},
      repoList: {repo_list_js},
      repoReadOnly: {read_only_js},
      repoAllowCommit: {allow_commit_js},
      repoInfo: {repo_js},
      subMaxLevel: 0,
      auto2top: true,
      noEmoji: true,
      plugins: [function (hook, vm) {{
        window.MD2WEB_DOCSIFY = vm;
        hook.doneEach(function () {{
          if (window.MD2WEB_SYNC_SITE) window.MD2WEB_SYNC_SITE();
          if (window.FolderView && window.FolderView.restoreRenamePosition) window.FolderView.restoreRenamePosition();
        }});
        // Prism 无对应组件的语言（cuda/p4/asm 等）改用近似语法高亮，源 md 不受影响
        var langMap = {prism_lang_map_js};
        hook.beforeEach(function (content) {{
          var inFence = false, fenceChar = '';
          return content.split('\\n').map(function (line) {{
            var m = line.match(/^\\s*(`{{3,}}|~{{3,}})(.*)$/);
            if (m) {{
              var marker = m[1].charAt(0);
              if (!inFence) {{
                inFence = true; fenceChar = marker;
                var lm = m[2].match(/^\\s*([A-Za-z0-9_+#.-]+)/);
                if (lm) {{
                  var target = langMap[lm[1].toLowerCase()];
                  if (target) {{
                    return line.replace(lm[1], target);
                  }}
                }}
              }} else if (marker === fenceChar) {{
                inFence = false; fenceChar = '';
              }}
            }}
            return line;
          }}).join('\\n');
        }});
      }}],
      customSearch: {{
        indexPath: '{search_index_path}',
        maxSidebarResults: 8,
        maxDialogResults: 50,
        minQueryLength: 2,
      }},
      customToc: {{
        enabled: true,
        minLevel: 1,
        maxLevel: 4,
        title: '本文目录',
      }},
    }}
  </script>
  <script src="lib/docsify.min.js?v=file-router-3"></script>
  <script src="lib/prism-autoloader.min.js"></script>
  <script>
    // docsify 会覆盖 window.Prism，因此 autoloader 必须在 docsify 之后加载；
    // 语言组件改从本地 lib/components/ 加载，运行时不请求 CDN
    if (window.Prism && Prism.plugins && Prism.plugins.autoloader) {{
      Prism.plugins.autoloader.languages_path = 'lib/components/';
    }}
  </script>
  <script src="lib/prism-init.js"></script>
  <script src="lib/front-matter.min.js"></script>
  <script src="lib/marked.min.js"></script>
  <script src="lib/purify.min.js"></script>
  <script src="lib/sanitize.js"></script>
  <script src="lib/katex/katex.min.js"></script>
  <script src="lib/katex/auto-render.min.js"></script>
  <script src="lib/math-init.js"></script>
  <script src="lib/custom-search.js"></script>
  <script src="lib/navigation-data.js"></script>
  <link rel="stylesheet" href="lib/diff-view.css">
  <script src="lib/diff-view.js"></script>
  <script src="lib/workspace.js"></script>
  <script src="lib/mermaid.min.js"></script>
  <script src="lib/mermaid-init.js"></script>
  <script src="lib/packetdiag.js"></script>
  <script src="lib/packetdiag-init.js"></script>
  <script src="lib/media-viewer.js"></script>
  <script src="lib/page-export.js"></script>
  <script src="lib/text-find.js"></script>
  <script src="lib/md-editor.js"></script>
  <script src="lib/ai-retrieval.js"></script>
  <script src="lib/ai-assistant.js"></script>
  <script src="lib/auth.js"></script>
  <script src="lib/settings.js"></script>
  <script src="lib/folder-view.js"></script>
  <script src="lib/md2web-feedback.js"></script>
</body>
</html>
"""
    index_path.parent.mkdir(parents=True, exist_ok=True)
    index_path.write_text(version_asset_urls(html_text), encoding="utf-8")
    print(f"  [生成] {index_path.name}")


MASTER_STYLE = """
  :root { color-scheme: light; }
  body { background: #f7f9fb; color: #1f2a37; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans SC", "Microsoft YaHei", sans-serif; margin: 0; padding: 28px 20px 60px; }
  .wrap { margin: 0 auto; max-width: 1080px; }
  h1 { font-size: 24px; margin: 0 0 6px; }
  .sub { color: #57606a; font-size: 13px; margin: 0 0 18px; }
  .tools { align-items: center; background: #fff; border: 1px solid #e3e8ee; border-radius: 10px; display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 10px; padding: 8px; position: sticky; top: 0; z-index: 100; }
  .tools input { background: #f8fafc; border: 1px solid #d5dee8; border-radius: 7px; flex: 1 1 300px; font: inherit; min-width: 220px; padding: 8px 12px; }
  .tools input:focus { border-color: #1f6feb; box-shadow: 0 0 0 3px rgba(31,111,235,.12); outline: 0; }
  .tools select { background: #fff; border: 1px solid #d5dee8; border-radius: 7px; color: #334155; font: inherit; padding: 8px 9px; }
  .tools label { align-items: center; color: #64748b; display: inline-flex; font-size: 12px; gap: 5px; white-space: nowrap; }
  .master-search-repo { position: relative; }
  .master-search-repo-toggle { align-items: center; background: #fff; border: 1px solid #d5dee8; border-radius: 7px; color: #334155; cursor: pointer; display: inline-flex; font: inherit; font-size: 12px; gap: 6px; padding: 8px 9px; }
  .master-search-repo-toggle:hover, .master-search-repo-toggle.is-active { border-color: #1f6feb; color: #1f6feb; }
  .master-search-repo-toggle.is-all { background: #eef4fd; border-color: #bfdbfe; }
  .master-search-repo-menu { background: #fff; border: 1px solid #d5dee8; border-radius: 8px; box-shadow: 0 12px 28px rgba(15,23,42,.16); min-width: 190px; padding: 6px; position: absolute; right: 0; top: calc(100% + 4px); z-index: 10; }
  .master-search-repo-menu[hidden] { display: none; }
  .master-search-repo-actions { border-bottom: 1px dashed #e6ebf1; display: flex; gap: 6px; margin-bottom: 4px; padding: 2px 4px 6px; }
  .master-search-repo-actions button { background: #f6f9fc; border: 1px solid #dbe2ea; border-radius: 5px; color: #506174; cursor: pointer; font: inherit; font-size: 11px; padding: 3px 8px; }
  .master-search-repo-actions button.is-selected { background: #1f6feb; border-color: #1f6feb; color: #fff; }
  .master-search-repo-list { max-height: 220px; max-height: min(220px, 35vh); overflow: auto; }
  .master-search-repo-item { align-items: center; border-radius: 6px; cursor: pointer; display: flex; font-size: 12px; gap: 6px; padding: 5px 6px; }
  .master-search-repo-item:hover { background: #f2f6fb; }
  .master-search-repo-item input { margin: 0; }
  .master-search-repo-item span { min-width: 0; overflow-wrap: anywhere; }
  @media (max-width: 600px) {
    .tools { top: 52px; }
    .master-search-repo-menu { box-sizing: border-box; left: 0; min-width: 0; right: auto; width: min(300px, calc(100vw - 58px)); }
  }
  .tools a, .tools button { background: #fff; border: 1px solid #d5dee8; border-radius: 8px; color: #1f6feb; cursor: pointer; font: inherit; padding: 8px 14px; text-decoration: none; }
  .tools a:hover, .tools button:hover { border-color: #1f6feb; }
  h2 { font-size: 15px; margin: 22px 0 10px; color: #57606a; }
  .cards { display: grid; gap: 12px; grid-template-columns: repeat(auto-fill, minmax(300px, 1fr)); }
  .card { background: #fff; border: 1px solid #e3e8ee; border-radius: 10px; color: inherit; display: block; padding: 14px 16px; text-decoration: none; }
  .card:hover { border-color: #1f6feb; box-shadow: 0 6px 18px rgba(15, 23, 42, .08); }
  .card strong { display: block; font-size: 15px; margin-bottom: 4px; }
  .card span { color: #57606a; display: block; font-size: 12.5px; overflow-wrap: anywhere; }
  .badge { background: #eef4fd; border-radius: 999px; color: #1f6feb; display: inline-block; font-size: 11px; margin-left: 6px; padding: 1px 8px; }
  .badge.readonly { background: #fff7ed; color: #b45309; }
  .badge.svn { background: #e8f1ff; color: #1d4ed8; }
  .badge.symlink { background: #f3e8ff; color: #7e22ce; }
  .badge.local { background: #ecfdf5; color: #047857; }
  .badge.broken { background: #fee2e2; color: #b91c1c; }
  .results { margin: 6px 0 18px; }
  .master-mode-section { margin: 14px 0 18px; }
  .master-mode-title { align-items: baseline; border-bottom: 1px solid #e3e8ee; color: #334155; display: flex; font-size: 14px; gap: 8px; margin: 0 0 8px; padding: 0 2px 7px; }
  .master-mode-title span { color: #64748b; font-size: 11px; font-weight: 400; }
  .results a { background: #fff; border: 1px solid #e3e8ee; border-radius: 8px; color: inherit; display: block; margin-bottom: 6px; padding: 8px 12px; text-decoration: none; }
  .results a:hover { border-color: #1f6feb; }
  .results small { color: #6b7a89; display: block; }
  .empty { color: #57606a; font-size: 13px; }
  .hint { color: #57606a; font-size: 12.5px; margin: 0 0 16px; }
  .hint a { color: #1f6feb; }
"""

MASTER_SCRIPT = """
  var repos = window.__MD2WEB_REPOS__ || [];
  var index = null;
  var indexPromise = null, searchEntries = null, searchVersion = 0, searchTimer = null;
  var input = document.querySelector('[data-master-search]');
  var repoToggle = document.querySelector('[data-master-repo-toggle]');
  var repoMenu = document.querySelector('[data-master-repo-menu]');
  var repoList = document.querySelector('[data-master-repo-list]');
  var repoLabel = document.querySelector('[data-master-repo-label]');
  var repoAll = document.querySelector('[data-master-repo-all]');
  var masterRepoFilter = [];
  var repoFilterMode = 'all';
  var modeSelect = document.querySelector('[data-master-mode]');
  var results = document.querySelector('[data-master-results]');
  window.addEventListener('md2web:repositories', function (event) {
    repos = event.detail;
    window.__MD2WEB_REPOS__ = repos;
    renderRepoMenu();
    if (input && input.value) search(input.value);
  });
  function load() {
    if (index) { return Promise.resolve(index); }
    if (indexPromise) return indexPromise;
    indexPromise = fetch('html/search-index.json').then(function (r) { return r.json(); }).then(function (data) {
      index = data; return data;
    }).catch(function () { index = {}; return index; });
    return indexPromise;
  }
  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, function (char) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char];
    });
  }
  function flatten(data) {
    var hits = [];
    Object.keys(data || {}).forEach(function (routeKey) {
      var page = data[routeKey] || {};
      Object.keys(page).forEach(function (slugKey) {
        if (slugKey === 'site') { return; }
        var entry = page[slugKey] || {};
        if (!entry.route && routeKey === '/') { return; }
        hits.push({
          slug: entry.slug || slugKey,
          route: entry.route || routeKey,
          title: entry.headingTitle || entry.title || entry.pageTitle || routeKey,
          pageTitle: entry.pageTitle || entry.title || routeKey,
          body: entry.body || '',
          site: page.site || 'html/index_all.html'
        });
      });
    });
    return hits;
  }
  // 文档名只取实际路由的末级文件名（解码并保留 .md），与 docsify 搜索保持一致
  function documentFileName(hit) {
    var route = String(hit.route || '').split('?')[0].replace(/\/+$/, '');
    var name = route.split('/').pop() || 'README.md';
    try { name = decodeURIComponent(name); } catch (error) { /* 保留原值 */ }
    return /\.md$/i.test(name) ? name : name + '.md';
  }
  function repoNames() {
    return repos.map(function (repo) { return String(repo.id || repo.mount || ''); }).filter(Boolean);
  }
  function renderRepoMenu() {
    if (!repoList) { return; }
    var names = repoNames();
    repoList.innerHTML = names.map(function (name) {
      var checked = repoFilterMode === 'all' || masterRepoFilter.indexOf(name) !== -1;
      return '<label class="master-search-repo-item"><input type="checkbox" data-master-repo-name="' + escapeHtml(name) + '"' + (checked ? ' checked' : '') + '><span>' + escapeHtml(name) + '</span></label>';
    }).join('') || '<span class="empty">没有可过滤的仓库</span>';
    if (repoLabel) { repoLabel.textContent = repoFilterMode === 'all' ? '仓库：全部仓库' : (repoFilterMode === 'none' ? '仓库：未选择' : '仓库：' + masterRepoFilter.length + ' 个'); }
    if (repoToggle) {
      repoToggle.classList.toggle('is-all', repoFilterMode === 'all');
      repoToggle.classList.toggle('is-active', repoFilterMode !== 'all');
    }
    if (repoAll) {
      repoAll.classList.toggle('is-selected', repoFilterMode === 'all');
      repoAll.setAttribute('aria-pressed', repoFilterMode === 'all' ? 'true' : 'false');
      repoAll.title = repoFilterMode === 'all' ? '已全选，再次点击取消全选' : '选择全部仓库';
    }
  }
  function toggleAllRepos() {
    if (repoFilterMode === 'all') {
      masterRepoFilter = [];
      repoFilterMode = 'none';
    } else {
      masterRepoFilter = repoNames();
      repoFilterMode = 'all';
    }
    renderRepoMenu();
    search(input && input.value);
  }
  function repoMatches(hit) {
    if (repoFilterMode === 'none') { return false; }
    if (repoFilterMode === 'all') { return true; }
    var route = String(hit.route || '').replace(/^\/+|\/+$/g, '');
    return repos.some(function (item) {
      var name = String(item.id || item.mount || '');
      if (masterRepoFilter.indexOf(name) === -1) { return false; }
      var mount = String(item.mount || '').replace(/^\/+|\/+$/g, '');
      return !!mount && (route === mount || route.indexOf(mount + '/') === 0);
    });
  }
  function renderMode(mode, hits) {
    if (!hits.length) { return ''; }
    var label = mode === 'file' ? '文档名匹配' : '全文匹配';
    return '<section class="master-mode-section"><h3 class="master-mode-title">' + label + '<span>' + hits.length + ' 条</span></h3>' +
      hits.slice(0, 40).map(function (hit) {
        var href = hit.site + '#/' + String(hit.route || '/').replace(/^\//, '');
        return '<a href="' + escapeHtml(href) + '"><strong>' + escapeHtml(hit.title) + '</strong>'
          + '<small>' + escapeHtml(hit.site) + ' · ' + escapeHtml(hit.route) + '</small>'
          + (mode === 'full' && hit.body ? '<small>' + escapeHtml(hit.body.slice(0, 120)) + '</small>' : '') + '</a>';
      }).join('') + '</section>';
  }
  function search(query) {
    var version = ++searchVersion;
    if (searchTimer) clearTimeout(searchTimer);
    if (input && input.dataset.searchMode === 'ai') return Promise.resolve();
    if (!String(query || '').trim()) { results.innerHTML = ''; return Promise.resolve(); }
    return load().then(function (data) {
      if (version !== searchVersion || input.dataset.searchMode === 'ai') return;
      var keyword = String(query || '').trim().toLowerCase();
      if (!keyword || (keyword.length < 2 && !/[一-鿿]/.test(keyword))) { results.innerHTML = ''; return; }
      var modes = modeSelect && modeSelect.value === 'both' ? ['file', 'full'] : [modeSelect ? modeSelect.value : 'both'];
      if (!searchEntries) {
        searchEntries = flatten(data);
        searchEntries.forEach(function (hit) {
          hit.fileName = documentFileName(hit);
          hit.searchName = hit.fileName.toLowerCase();
          hit.searchBody = String(hit.body || '').toLowerCase();
        });
      }
      var flattened = searchEntries.filter(repoMatches);
      // 文档名匹配：只看末级文件名，按文档去重（同名文档的多个章节只保留一条）
      var seenFiles = {};
      var fileHits = [];
      flattened.forEach(function (hit) {
        var name = hit.fileName;
        if (hit.searchName.indexOf(keyword) === -1) { return; }
        var key = String(hit.route || '').replace(/\/+$/, '');
        if (seenFiles[key]) { return; }
        seenFiles[key] = true;
        fileHits.push({
          route: hit.route,
          slug: hit.route,
          site: hit.site,
          title: name,
          pageTitle: name,
          body: ''
        });
      });
      // 全文匹配：只匹配正文，与文档名结果分开
      var fullHits = flattened.filter(function (hit) {
        return hit.searchBody.indexOf(keyword) !== -1;
      });
      var html = modes.map(function (mode) {
        return renderMode(mode, mode === 'file' ? fileHits : fullHits);
      }).join('');
      results.innerHTML = html || '<p class="empty">没有匹配的文档，请尝试更换关键词、仓库或搜索模式。</p>';
    });
  }
  function rememberReadingQuery(href, query) {
    var value = String(href || '');
    var hashIndex = value.indexOf('#');
    if (hashIndex === -1 || !query) { return; }
    var route = value.slice(hashIndex + 1).split('?')[0].replace(/[.]md$/i, '').replace(/\/+$/, '') || '/';
    try {
      localStorage.setItem('md2web:search-reading', JSON.stringify({
        query: query, route: route, at: Date.now()
      }));
    } catch (error) { /* 隐私模式忽略 */ }
  }

  if (results) {
    results.addEventListener('click', function (event) {
      var link = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (link && input) {
        rememberReadingQuery(link.getAttribute('href'), input.value.trim());
      }
    }, true);
  }

  if (input) {
    input.addEventListener('md2web:search-submit', function () { search(input.value); });
    input.addEventListener('input', function (event) {
      searchVersion++;
      if (searchTimer) clearTimeout(searchTimer);
      if (event.isComposing || input.dataset.searchMode === 'ai') return;
      if (!input.value.trim()) { results.innerHTML = ''; return; }
      searchTimer = setTimeout(function () { search(input.value); }, 160);
    });
    input.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && !event.isComposing && input.dataset.searchMode !== 'ai') {
        event.preventDefault();
        var requested = input.value;
        search(requested).then(function () {
          if (requested !== input.value || input.dataset.searchMode === 'ai') return;
          var first = results.querySelector('a');
          if (first) { window.location.href = first.getAttribute('href'); }
        });
      }
    });
  }
  renderRepoMenu();
  if (repoToggle && repoMenu) {
    repoToggle.addEventListener('click', function () {
      repoMenu.hidden = !repoMenu.hidden;
      repoToggle.setAttribute('aria-expanded', repoMenu.hidden ? 'false' : 'true');
    });
  }
  if (repoAll) { repoAll.addEventListener('click', toggleAllRepos); }
  if (repoList) {
    repoList.addEventListener('change', function (event) {
      var name = event.target && event.target.getAttribute('data-master-repo-name');
      if (!name) { return; }
      var index = masterRepoFilter.indexOf(name);
      if (repoFilterMode === 'all') {
        masterRepoFilter = repoNames();
        repoFilterMode = 'selected';
        index = masterRepoFilter.indexOf(name);
      }
      if (event.target.checked && index === -1) { masterRepoFilter.push(name); }
      if (!event.target.checked && index !== -1) { masterRepoFilter.splice(index, 1); }
      repoFilterMode = masterRepoFilter.length === 0 ? 'none' : (masterRepoFilter.length === repoNames().length ? 'all' : 'selected');
      renderRepoMenu();
      search(input && input.value);
    });
  }
  if (modeSelect) { modeSelect.addEventListener('change', function () { search(input && input.value); }); }
"""


LEGACY_ROOT_ARTIFACTS = (
    "index_all.html", "md2web_config.html", "md2web_feedback.html", "README.md",
    "_sidebar.md", "search-index.json",
)


def cleanup_legacy_root_artifacts():
    """旧布局在 docs 根目录留下的页面/数据文件：迁移到 docs/html/ 后删除。"""
    removed = []
    for name in LEGACY_ROOT_ARTIFACTS:
        path = DOCS_DIR / name
        if path.is_file():
            try:
                path.unlink()
                removed.append(name)
            except OSError:
                pass
    for pattern in ("index_*.html", "_sidebar_*.md", "search-index_*.json"):
        for path in sorted(DOCS_DIR.glob(pattern)):
            if path.name == "index.html":
                continue
            try:
                path.unlink()
                removed.append(path.name)
            except OSError:
                pass
    if removed:
        print(f"  [清理] 旧布局残留 {len(removed)} 个：{', '.join(removed[:6])}")


def cleanup_repo_artifacts(repos, folder_pages=()):
    """删除已不在配置里的仓库入口页/侧栏/索引/离线数据，避免遗留旧仓库页面。"""
    cleanup_legacy_root_artifacts()
    HTML_DIR.mkdir(parents=True, exist_ok=True)
    keep = {repo["id"] for repo in repos}
    page_names = list(folder_pages or [])
    for name in page_names:
        keep.add(name[len("index_"):-len(".html")] if name.startswith("index_") and name.endswith(".html") else name)
    removed = []
    patterns = [
        ("index_*.html", lambda name: name[len("index_"):-len(".html")]),
        ("_sidebar_*.md", lambda name: name[len("_sidebar_"):-len(".md")]),
        ("search-index_*.json", lambda name: name[len("search-index_"):-len(".json")]),
    ]
    # search-index_<仓库>.json 是历史产物（现统一用全站 search-index.json），全部清理
    for path in sorted(HTML_DIR.glob("search-index_*.json")):
        try:
            path.unlink()
            removed.append(path.name)
        except OSError:
            pass
    for pattern, extract in patterns[:2]:
        for path in sorted(HTML_DIR.glob(pattern)):
            if path.name in ("index_all.html",):
                continue
            repo_id = extract(path.name)
            if repo_id not in keep:
                try:
                    path.unlink()
                    removed.append(path.name)
                except OSError:
                    pass
    for path in sorted(LIB_DIR.glob("offline-data_*.js")):
        repo_id = path.name[len("offline-data_"):-len(".js")]
        if repo_id not in keep:
            try:
                path.unlink()
                removed.append(path.name)
            except OSError:
                pass
    keep_homes = {repo_home_name(repo["id"]) for repo in repos}
    for name in page_names:
        if name.startswith("index_") and name.endswith(".html"):
            keep_homes.add("_home_" + name[len("index_"):-len(".html")] + ".md")
    for path in sorted(HTML_DIR.glob("_home_*.md")):
        if path.name not in keep_homes:
            try:
                path.unlink()
                removed.append(path.name)
            except OSError:
                pass
    if removed:
        print(f"  [清理] 已删除 {len(removed)} 个不再使用的仓库产物：{', '.join(removed[:6])}")


class ReferenceWebParser(HTMLParser):
    """只提取参考网页标题和可搜索文本，不执行网页脚本。"""
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.title_parts = []
        self.text_parts = []
        self.in_title = False
        self.ignored = []

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style', 'template', 'noscript'):
            self.ignored.append(tag)
        if tag == 'title':
            self.in_title = True

    def handle_endtag(self, tag):
        if self.ignored and tag == self.ignored[-1]:
            self.ignored.pop()
        if tag == 'title':
            self.in_title = False

    def handle_data(self, data):
        if not self.ignored:
            if self.in_title:
                self.title_parts.append(data)
            else:
                self.text_parts.append(data)


def scan_reference_web(docs_dir=None):
    """递归索引用户放入 html/ref 的网页，跳过生成的索引页及链接目录。"""
    root = (Path(docs_dir) / 'html' if docs_dir else HTML_DIR) / 'ref'
    items = []
    if not root.is_dir() or folder_sources.is_directory_link(root):
        return items
    for directory, dirs, files in os.walk(str(root), followlinks=False):
        dirs[:] = sorted(name for name in dirs if not name.startswith('.')
                         and name != '回收站' and not folder_sources.is_directory_link(Path(directory) / name))
        for name in sorted(files):
            path = Path(directory) / name
            relative = path.relative_to(root).as_posix()
            if (name.startswith('.') or path.suffix.lower() not in ('.html', '.htm')
                    or relative.lower() == 'index_html.html' or path.is_symlink()):
                continue
            raw = path.read_bytes()
            try:
                source = raw.decode('utf-8-sig')
            except UnicodeDecodeError:
                source = raw.decode('gb18030', errors='replace')
            parser = ReferenceWebParser()
            parser.feed(source)
            title = ' '.join(' '.join(parser.title_parts).split()) or path.stem
            text = ' '.join(' '.join(parser.text_parts).split())
            items.append({'title': title, 'path': relative,
                          'url': 'html/ref/' + quote(relative, safe='/'),
                          'text': text, 'size': len(raw)})
    return sorted(items, key=lambda item: item['path'].lower())


def generate_reference_web(items=None, docs_dir=None):
    """生成可在 file:// 下直接搜索的参考网页索引，不改动参考网页原文件。"""
    items = scan_reference_web(docs_dir) if items is None else items
    root = (Path(docs_dir) / 'html' if docs_dir else HTML_DIR) / 'ref'
    lib = Path(docs_dir) / 'lib' if docs_dir else LIB_DIR
    if folder_sources.is_directory_link(root) or folder_sources.is_directory_link(lib):
        raise BuildError('参考网页索引目录不能是软链接')
    root.mkdir(parents=True, exist_ok=True)
    lib.mkdir(parents=True, exist_ok=True)
    for name in ('reference-web.js', 'reference-web.css'):
        (lib / name).write_bytes((ROOT / 'web' / name).read_bytes())
    data = json.dumps(items, ensure_ascii=False).replace('<', '\\u003c')
    (lib / 'reference-web-data.js').write_text(
        'window.__REFERENCE_WEB_DATA__ = ' + data + ';\n', encoding='utf-8')
    page = (ROOT / 'web' / 'reference-web.html').read_text(encoding='utf-8')
    links = ''.join('<a class="web-result" href="' + html.escape(item['url'], quote=True)
                    + '" target="_blank" rel="noopener"><h2>' + html.escape(item['title'])
                    + '</h2><p class="web-path">' + html.escape(item['path']) + '</p></a>' for item in items)
    page = page.replace('<!-- REFERENCE_WEB_LINKS -->', links)
    (root / 'index_html.html').write_text(version_asset_urls(page, docs_dir), encoding='utf-8')


def generate_master_index_html(repos, title=DEFAULT_TITLE, all_page="index_all.html", config_page="md2web_config.html",
                               reference_web=None):
    """生成总览首页 index.html：按仓库分组列出各仓库入口页，并提供跨仓库搜索。"""
    groups = {}
    for repo in repos:
        groups.setdefault(repo["group"], []).append(repo)
    sections = []
    for group in sorted(groups):
        cards = []
        for repo in groups[group]:
            badges = ''
            source_mode = repo.get("source_mode", "svn")
            if source_mode == "symlink":
                badges += '<span class="badge symlink">↗ 软链接</span>'
                if not repo.get("link_exists", True):
                    badges += '<span class="badge broken">链接失效</span>'
            elif source_mode == "local":
                badges += '<span class="badge local">本地文件夹</span>'
            else:
                badges += '<span class="badge svn">SVN 库</span>'
            if repo.get("read_only"):
                badges += '<span class="badge readonly">只读</span>'
            if not repo.get("allow_commit", True):
                badges += '<span class="badge readonly">禁止合入</span>'
            if source_mode == "symlink":
                note = "→ " + (repo.get("link_target") or "目标目录未配置")
                if not repo.get("link_exists", True):
                    note += "（链接失效，请检查目标目录）"
                elif not repo.get("read_only") and repo.get("allow_commit", True):
                    note += "（可读写）"
            elif source_mode == "svn":
                note = repo.get("url") or "（未填写 SVN 地址）"
            else:
                note = "本地文件夹（不连接 SVN）"
            cards.append(
                '<a class="card" href="' + HTML_PREFIX + repo_page_name(repo["id"]) + '">'
                + '<strong>' + html.escape(str(repo.get('display_name') or repo["id"])) + badges + '</strong>'
                + '<span>目录：' + html.escape(str(repo["mount"])) + '</span>'
                + '<span>' + html.escape(str(note)) + '</span>'
                + '</a>'
            )
        sections.append('<h2>' + html.escape(str(group)) + '</h2><div class="cards">' + ''.join(cards) + '</div>')
    if not repos:
        sections.append('<p class="empty">还没有配置仓库：请在 <a href="' + config_page + '">' + config_page
                        + '</a> 中添加 SVN 仓库与目录映射，然后重新构建或等待自动同步。</p>')
    reference_cards = []
    for kind in ("pdf", "word", "excel", "ppt"):
        (DOCS_DIR / kind).mkdir(parents=True, exist_ok=True)
    reference_cards.append('<a class="card" href="' + HTML_PREFIX + 'reference_library.html"><strong>参考文献库</strong><span>PDF、Word、Excel、PPT 统一管理与预览</span></a>')
    reference_cards.append('<a class="card" href="html/reference_code.html"><strong>参考代码库</strong><span>目录浏览、文件/符号/全文检索、实时搜索与右键问 AI</span></a>')
    webpages = scan_reference_web() if reference_web is None else reference_web
    web_cards = ['<a class="card" href="html/ref/index_html.html"><strong>参考网页索引与搜索</strong>'
                 '<span>共 %d 个网页 · 搜索标题、文件名和正文</span></a>' % len(webpages)]
    for item in webpages:
        web_cards.append('<a class="card" href="' + html.escape(item['url'], quote=True)
                         + '" target="_blank" rel="noopener"><strong>' + html.escape(item['title'])
                         + '</strong><span>' + html.escape(item['path']) + '</span></a>')
    page = f"""<!DOCTYPE html>
<!-- 站点基于 docsify 4.13.1（MIT，https://github.com/docsifyjs/docsify）构建；
     第三方组件与许可见 THIRD-PARTY-NOTICES.md -->
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>{html.escape(title)}</title>
  <link rel="stylesheet" href="lib/auth.css">
  <style>{MASTER_STYLE}</style>
  <link rel="stylesheet" href="lib/home.css">
</head>
<body>
  <div class="wrap">
    <a class="skip-link" href="#knowledge">跳到知识库</a>
    <header class="home-header"><a class="home-brand" href="index.html">文档中心</a><nav aria-label="首页导航"><a href="#knowledge">浏览知识库</a><a href="#references">参考资料</a><a href="{HTML_PREFIX}{config_page}">管理设置</a></nav></header>
    <main id="home-main">
    <section class="home-hero" aria-labelledby="home-title"><p class="home-eyebrow">查文档 · 找资料 · 问 AI</p><h1 id="home-title">{html.escape(title)}</h1>
    <p class="sub">输入关键词查找文档，或按资料类型直接进入。</p></section>
    <section class="home-search" aria-label="搜索文档"><div class="home-section-caption"><h2>搜索文档</h2><a href="{HTML_PREFIX}{all_page}">浏览全部文档 →</a></div>
    <div class="home-search-tabs" role="group" aria-label="搜索方式"><button type="button" data-home-mode="search" aria-pressed="true">关键词搜索</button><button type="button" data-home-mode="ai" aria-pressed="false">向 AI 提问</button></div>
    <div class="tools">
      <input type="search" placeholder="搜索全部仓库（文档名和全文）" data-master-search
             aria-label="搜索全部仓库的文档名和全文">
      <button type="button" class="home-search-submit" data-home-submit>搜索</button>
      <div class="master-search-repo" data-master-repo-filter>
        <button type="button" class="master-search-repo-toggle is-all" data-master-repo-toggle aria-expanded="false" aria-label="搜索仓库范围"><span data-master-repo-label>仓库：全部仓库</span><span>▾</span></button>
        <div class="master-search-repo-menu" data-master-repo-menu hidden>
          <div class="master-search-repo-actions"><button type="button" data-master-repo-all class="is-selected" aria-pressed="true">全部仓库</button></div>
          <div class="master-search-repo-list" data-master-repo-list></div>
        </div>
      </div>
      <label>模式<select class="master-search-mode" data-master-mode aria-label="搜索模式"><option value="both" selected>文档名和全文</option><option value="file">仅文档名</option><option value="full">仅全文</option></select></label>
    </div>
    <p class="hint">支持文档标题与正文检索；可通过仓库和模式缩小范围。参考文献、网页与代码请使用下方专属入口。</p>
    <div class="results" data-master-results aria-live="polite"></div>
    <div data-home-ai hidden></div></section>
    <nav class="home-shortcuts" aria-label="按资料类型查找"><a href="{HTML_PREFIX}{all_page}"><strong>文档知识库 →</strong><span>按目录浏览 Markdown 文档</span></a>
    <a href="html/reference_library.html"><strong>参考文献 →</strong><span>PDF · Word · Excel · PPT</span></a><a href="html/ref/index_html.html"><strong>参考网页 →</strong><span>网页标题与正文搜索</span></a>
    <a href="html/reference_code.html"><strong>参考代码 →</strong><span>文件、符号与全文检索</span></a></nav>
    <section id="knowledge" class="home-knowledge" aria-labelledby="knowledge-title"><div class="home-section-caption"><div><h2 id="knowledge-title">浏览知识库</h2><p>按主题分组，选择一个知识库开始阅读。</p></div><a href="{HTML_PREFIX}{all_page}">全部文档 →</a></div>
    <div data-master-repositories>{''.join(sections)}</div></section>
    <details id="code-repositories" class="home-knowledge"><summary>代码库同步信息与版本</summary><section aria-labelledby="code-repositories-title"><div class="home-section-caption"><div><h2 id="code-repositories-title">代码库信息</h2><p>当前已同步的代码版本与 SVN 来源</p></div></div><div data-code-repository-info>登录服务器后查看代码库信息；离线页面不保存代码库配置。</div></section></details>
    <section id="references" class="home-references" aria-labelledby="references-title"><div class="home-section-caption"><h2 id="references-title">参考资料</h2></div><div class="home-reference-grid"><div><h3>参考文献</h3>{''.join(reference_cards)}</div><div><h3>参考网页</h3><div class="cards">{''.join(web_cards)}</div></div></div></section>
    </main><footer class="home-footer"><span>随时查阅，专注阅读</span><nav aria-label="帮助与管理"><a href="{HTML_PREFIX}md2web_feedback.html">读者反馈</a><a href="{HTML_PREFIX}md2web_recycle.html?mount=md">回收站</a><a href="{HTML_PREFIX}{config_page}">仓库配置</a><a href="#home-title">返回顶部 ↑</a></nav></footer>
  </div>
  <script>window.__MD2WEB_REPOS__ = {json.dumps(repos, ensure_ascii=False)};</script>
  <script>{MASTER_SCRIPT}</script>
  <link rel="stylesheet" href="lib/ai-assistant.css">
  <script src="lib/purify.min.js"></script>
  <script src="lib/marked.min.js"></script>
  <script src="lib/sanitize.js"></script>
  <script src="lib/ai-retrieval.js"></script>
  <script src="lib/ai-assistant.js"></script>
  <script src="lib/home-search.js"></script>
  <script src="lib/home-repositories.js"></script>
  <script src="lib/auth.js"></script>
  <script src="lib/md2web-feedback.js"></script>
</body>
</html>
"""
    index_path = DOCS_DIR / "index.html"
    index_path.write_text(version_asset_urls(page), encoding="utf-8")
    print(f"  [生成] index.html（总览：{len(repos)} 个仓库 / {len(groups)} 个分组）")


def generate_standalone_page(html_name, js_name, label):
    """把独立页面（web/<html> + web/<js>）复制到 docs/html/。"""
    html_source = ROOT / "web" / html_name
    if not html_source.is_file():
        return False
    LIB_DIR.mkdir(parents=True, exist_ok=True)
    HTML_DIR.mkdir(parents=True, exist_ok=True)
    js_source = ROOT / "web" / js_name
    if js_source.is_file():
        (LIB_DIR / js_name).write_text(js_source.read_text(encoding="utf-8"), encoding="utf-8")
    (HTML_DIR / html_name).write_text(version_asset_urls(html_source.read_text(encoding="utf-8")),
                                      encoding="utf-8")
    print(f"  [生成] {html_name}（{label}）")
    return True


def generate_config_page():
    """把配置页（web/md2web_config.html + web/md2web-config.js）复制到 docs/。"""
    generate_standalone_page("md2web_config.html", "md2web-config.js", "仓库配置页")


def generate_feedback_page():
    """把读者反馈页（web/md2web_feedback.html + web/md2web-feedback.js）复制到 docs/。"""
    generate_standalone_page("md2web_feedback.html", "md2web-feedback.js", "读者反馈")


def generate_reference_pages():
    """生成统一的 PDF、Word、Excel 参考文献管理页及其入口别名。"""
    reference_data = {}
    for kind in ("pdf", "word", "excel", "ppt"):
        root = DOCS_DIR / kind
        root.mkdir(parents=True, exist_ok=True)
        items = []
        for path in sorted(root.rglob("*"), key=lambda p: str(p).lower()):
            if path.name.startswith(".") or path.name == "回收站" or "回收站" in path.parts:
                continue
            if path.is_dir():
                items.append(reference_tools.item_info(path, root, kind, "folder"))
            elif path.is_file():
                items.append(reference_tools.item_info(path, root, kind, "file"))
        reference_data[kind] = items
    (LIB_DIR / "reference-data.js").write_text(
        "window.__MD2WEB_REFERENCE_DATA__ = " + json.dumps(reference_data, ensure_ascii=False).replace("</", "<\\/") + ";\n",
        encoding="utf-8"
    )
    generate_standalone_page("reference_library.html", "reference-library.js", "参考文献")
    generate_standalone_page("reference_code.html", "reference-code.js", "参考代码库")
    generate_standalone_page("reference_preview.html", "reference-preview.js", "参考文献预览")
    office_bundle = ROOT / "web" / "reference-office.bundle.js"
    if office_bundle.is_file():
        (LIB_DIR / office_bundle.name).write_bytes(office_bundle.read_bytes())
    for kind in ("pdf", "word", "excel", "ppt"):
        for folder in sorted([p for p in root.iterdir() if p.is_dir() and p.name != "回收站"], key=lambda p: p.name.lower()):
            safe = re.sub(r"[^0-9A-Za-z一-鿿_-]+", "_", folder.name).strip("_") or "folder"
            page = HTML_DIR / ("index_%s_%s.html" % (kind, safe))
            href = "html/reference_library.html?kind=%s&path=%s" % (kind, urllib.parse.quote(folder.name, safe=""))
            page.write_text('<!doctype html><html><head><meta charset="utf-8"><base href="../"><meta http-equiv="refresh" content="0;url=%s"></head><body>正在打开参考文献…</body></html>' % href, encoding="utf-8")


def navigation_data(pages, repos):
    by_mount = {repo['mount']: repo for repo in repos}
    folders = {}
    for relative, page in pages.items():
        mount = 'md/' + relative
        repo = by_mount.get(mount, {})
        folders[mount] = {'href': 'html/' + page,
                          'label': repo.get('display_name') or relative.split('/')[-1],
                          'repositoryId': repo.get('id', '')}
    return {'folders': folders}


def publish_navigation(pages, repos):
    payload = navigation_data(pages, repos)
    for path in config_candidates():
        if path.is_file():
            payload['pathAliases'] = json.loads(path.read_text(encoding='utf-8')).get('pathAliases', {})
            break
    data = json.dumps(payload, ensure_ascii=False, sort_keys=True)
    (HTML_DIR / 'navigation-map.json').write_text(data, encoding='utf-8')
    (LIB_DIR / 'navigation-data.js').write_text(
        'window.MD2WEB_NAVIGATION=' + data.replace('</', '<\\/') + ';\n'
        '(function(){var aliases=window.MD2WEB_NAVIGATION.pathAliases||{};'
        'var hash=location.hash;try{hash=decodeURIComponent(hash);}catch(e){}'
        'Object.keys(aliases).sort(function(a,b){return b.length-a.length;}).some(function(old){'
        'if(hash.indexOf("#/"+old+"/")===0){location.replace(location.pathname+location.search+"#/"+aliases[old]+hash.slice(old.length+2));return true;}'
        'return false;});})();', encoding='utf-8')


def publish_site_version(root):
    import hashlib
    import os
    def digest(paths):
        value = hashlib.sha256()
        for path in sorted(paths):
            value.update(str(path.relative_to(root)).encode('utf-8'))
            value.update(path.read_bytes())
        return value.hexdigest()[:20]
    html_dir = root / 'html'
    data = {'searchVersion': digest(html_dir.glob('search-index*.json')),
            'navigationVersion': digest(list(html_dir.glob('_sidebar*.md')) +
                                        list(html_dir.glob('navigation-map.json'))),
            'contentVersion': digest((root / 'md').rglob('*.md'))}
    data['buildId'] = hashlib.sha256(json.dumps(data, sort_keys=True).encode('utf-8')).hexdigest()[:20]
    target = html_dir / 'site-version.json'
    temporary = target.with_suffix('.tmp')
    temporary.write_text(json.dumps(data, sort_keys=True), encoding='utf-8')
    os.replace(str(temporary), str(target))
    return data


def main(argv=None):
    global CONFIG_PATH
    args = parse_args(argv)
    CONFIG_PATH = Path(args.config).resolve() if args.config else None

    print("=== Docsify 离线文档站 构建工具 ===\n")
    print(f"源文档目录: {display_path(MD_DIR)}")
    print(f"输出目录: {display_path(DOCS_DIR)}")
    print(f"站点标题: {args.title}\n")

    try:
        md_files, contents = scan_markdown_snapshot(MD_DIR, allow_empty=args.allow_empty)
        if args.reconcile_config:
            config_path = CONFIG_PATH or ROOT / 'config' / 'server.local.json'
            if config_path.is_file():
                config = server_config.load_config(config_path, DOCS_DIR, allow_incomplete=True)
                report = server_config.reconcile_deleted_folders(config, DOCS_DIR)
                if report['changed']:
                    print('已清理删除目录的配置：' + '、'.join(report['repositories'] + report['folderGroups']))
    except (BuildError, OSError, UnicodeDecodeError, server_config.ConfigError) as error:
        print(f"  错误: {error}")
        sys.exit(1)

    print(f"共 {len(md_files)} 个文档\n")

    try:
        if args.index_only:
            print("=== 只刷新搜索索引与离线数据（不重新生成站点文件） ===\n")
            repos = load_all_repos()
            md_dirs = scan_directories(MD_DIR)
            pages = folder_page_map(md_dirs, repos)
            HTML_DIR.mkdir(parents=True, exist_ok=True)
            generate_search_index(md_files, args.title, repos=repos, contents=contents)
            generate_offline_data(md_files, sidebar=HTML_PREFIX + "_sidebar.md", contents=contents)
            for repo in repos:
                sub = mount_subpath(repo["mount"])
                repo_files = files_for_mount(md_files, repo["mount"])
                sidebar = f"_sidebar_{repo['id']}.md"
                generate_offline_data(repo_files, path=LIB_DIR / f"offline-data_{repo['id']}.js",
                                      search_index_path=HTML_DIR / "search-index.json",
                                      sidebar=HTML_PREFIX + sidebar,
                                      include_readme=False,
                                      homepage=(HTML_PREFIX + repo_home_name(repo["id"])) if not repo_files else None,
                                      contents=contents,
                                      extra_pages=folder_extras_for(md_dirs, pages, sub))
            publish_navigation(pages, repos)
            publish_site_version(DOCS_DIR)
            print("\n=== 索引刷新完成 ===")
            return

        print("1. 检查离线依赖...")
        ensure_assets(offline=args.offline)
        patch_docsify_file_router()
        patch_docsify_markdown_punctuation()
        patch_docsify_css()
        ensure_prism_components(MD_DIR, md_files, offline=args.offline, contents=contents)
        generate_custom_search_assets()

        print("2. 生成导航、首页、搜索索引...")
        repos = load_all_repos()
        md_dirs = scan_directories(MD_DIR)
        pages = folder_page_map(md_dirs, repos)
        HTML_DIR.mkdir(parents=True, exist_ok=True)
        publish_navigation(pages, repos)
        generate_sidebar(md_files, path=HTML_DIR / "_sidebar.md", link_first_level=True,
                         dir_paths=md_dirs, folder_pages=pages)
        generate_readme(md_files, args.title, repos=repos, path=HTML_DIR / "README.md")
        generate_search_index(md_files, args.title, repos=repos, path=HTML_DIR / "search-index.json", contents=contents)
        generate_offline_data(md_files, sidebar=HTML_PREFIX + "_sidebar.md", contents=contents)

        print("3. 生成文件夹入口页与多仓库页面...")
        cleanup_repo_artifacts(repos, folder_pages=list(pages.values()))

        def repo_for_rel(rel):
            repo, _ = repo_for_route("md/" + rel, repos)
            return repo or {}

        # 预生成文件夹首页与专属侧栏：供入口页与离线快照使用
        homepage_by_rel = {}
        image_only_by_rel = {}
        sidebar_by_rel = {}
        for rel in md_dirs:
            docs = files_for_mount(md_files, "md/" + rel)
            images = list_images(MD_DIR / rel)
            repo = repo_for_rel(rel)
            readme = MD_DIR / rel / "README.md"
            if docs:
                homepage = ("md/" + rel + "/README.md") if readme.is_file() else ("md/" + docs[0])
            else:
                homepage = write_folder_home(rel, pages[rel], False, images, repo)
            homepage_by_rel[rel] = homepage
            image_only_by_rel[rel] = bool(images) and not docs
            if "/" in rel:
                # 子文件夹专属侧栏：效果类似仓库入口页，只显示到达该文件夹的路径与其中内容，
                # 不列出同级的其它子文件夹入口页
                sidebar = "_sidebar_" + pages[rel][len("index_"):-len(".html")] + ".md"
                generate_sidebar(files_for_mount(md_files, "md/" + rel), path=HTML_DIR / sidebar,
                                 heading=rel.split("/")[-1], top_link=HTML_PREFIX + pages[rel],
                                 dir_paths=dirs_for_mount(md_dirs, "md/" + rel), folder_pages=pages)
                sidebar_by_rel[rel] = sidebar

        generate_index_html(args.title, path=HTML_DIR / "index_all.html", site_name=args.title,
                            repo={"all": True}, repos=repos, route_sidebar=True,
                            homepage=HTML_PREFIX + "README.md", home_link="index.html")
        for repo in repos:
            sub = mount_subpath(repo["mount"])
            repo_files = files_for_mount(md_files, repo["mount"])
            page = repo_page_name(repo["id"])
            sidebar = f"_sidebar_{repo['id']}.md"
            # 统一使用全站索引：仓库入口页的「全部文档」范围也能搜到其他仓库的内容
            search_index = "search-index.json"
            offline_data = f"lib/offline-data_{repo['id']}.js"
            generate_sidebar(repo_files, path=HTML_DIR / sidebar, heading=repo.get('display_name') or repo["id"],
                             top_link=HTML_PREFIX + page,
                             dir_paths=dirs_for_mount(md_dirs, repo["mount"]),
                             folder_pages=pages)
            homepage = homepage_by_rel.get(sub)
            if homepage is None:
                homepage = write_folder_home(sub or repo["id"], page, False,
                                             list_images(MD_DIR / sub) if sub else [], repo)
            generate_offline_data(repo_files, path=LIB_DIR / f"offline-data_{repo['id']}.js",
                                  search_index_path=HTML_DIR / "search-index.json",
                                  sidebar=HTML_PREFIX + sidebar,
                                  include_readme=False, homepage=homepage, contents=contents,
                                  extra_pages=folder_extras_for(md_dirs, pages, sub))
            generate_index_html(args.title, path=HTML_DIR / page, page_name=page,
                                site_name=f"{repo['id']} · {args.title}",
                                sidebar=sidebar, search_index=search_index, offline_data=offline_data,
                                homepage=homepage, read_only=repo.get("read_only", False),
                                allow_commit=repo.get("allow_commit", True), repo=repo,
                                repos=repos, route_sidebar=not image_only_by_rel.get(sub, False),
                                home_link=HTML_PREFIX + "index_all.html")
        # 配置仓库入口已生成，子目录循环不得覆盖它（包括嵌套仓库）。
        repository_mounts = {mount_subpath(repo['mount']) for repo in repos}
        # 子文件夹入口页：与仓库入口页一致的 docsify 应用，范围限定在该文件夹
        for rel in md_dirs:
            if "/" not in rel or rel in repository_mounts:
                continue
            repo = repo_for_rel(rel)
            if not repo:
                continue
            page = pages[rel]
            leaf = rel.split("/")[-1]
            repo_page = repo_page_name(repo["id"])
            generate_index_html(args.title, path=HTML_DIR / page, page_name=page,
                                site_name=f"{leaf} · {args.title}",
                                sidebar=sidebar_by_rel.get(rel), search_index="search-index.json",
                                offline_data=f"lib/offline-data_{repo['id']}.js",
                                homepage=homepage_by_rel.get(rel), read_only=repo.get("read_only", False),
                                allow_commit=repo.get("allow_commit", True),
                                repo={"mount": "md/" + rel, "id": page, "label": leaf, "all": False},
                                repos=repos, route_sidebar=not image_only_by_rel.get(rel, False),
                                home_link=HTML_PREFIX + repo_page, recycle_mount=repo["mount"])
        reference_web = scan_reference_web()
        generate_reference_web(reference_web)
        generate_master_index_html(repos, args.title, reference_web=reference_web)
        generate_config_page()
        generate_feedback_page()
        generate_standalone_page("md2web_recycle.html", "md2web-recycle.js", "回收站")
        generate_reference_pages()
        folders = ['md/' + path for path in scan_directories(MD_DIR)]
        (LIB_DIR / 'source-folders.json').write_text(json.dumps({'folders': folders}, ensure_ascii=False), encoding='utf-8')

        publish_site_version(DOCS_DIR)
        print("\n=== 构建完成 ===")
        print("\n启动本地预览: python serve.py")
        print("本机打开: http://localhost:8882")
        print("局域网访问: http://<这台机器的IP>:8882")
    except (BuildError, OSError, UnicodeDecodeError) as error:
        print(f"  错误: {error}")
        sys.exit(1)


if __name__ == "__main__":
    main()
