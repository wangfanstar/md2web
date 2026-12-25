"""跨平台预览 / 认证编辑服务入口。

- 默认启动**认证编辑服务**（Flask + Waitress，Python 3.6.8+ 同一套依赖 server/requirements.txt），
  地址与端口取 `--config`（默认 config/server.local.json）：匿名只读，登录后可编辑草稿并提交 SVN。
- `--preview`：只读预览。静态站点、自动重建与本机 AI 代理可用，写接口一律拒绝。
- 监听地址：`--bind` 优先；认证服务其次取配置 server.bind（默认 127.0.0.1），预览默认 0.0.0.0。
- 只管理本项目自身的实例（pidfile），不再扫描并终止所有 serve.py 进程。
"""

import argparse
import errno
import functools
import http.server
import json
import os
import shlex
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path
from server import folder_sources

BUILD_LOCK = threading.RLock()

from server.paths import is_blocked_static_path

ROOT = Path(__file__).parent
AI_API_PREFIX = "/__ai/"
AI_MAX_BODY = 4 * 1024 * 1024
AI_HOP_HEADERS = {"host", "content-length", "connection", "transfer-encoding", "accept-encoding", "content-type"}
WRITE_PREFIXES = ("/__md/", "/__svn/", "/__operations/", "/gt_feedback/")
DEFAULT_PIDFILE = ROOT / "data" / "serve.pid"


if hasattr(http.server, "ThreadingHTTPServer"):
    _ThreadingHTTPServer = http.server.ThreadingHTTPServer
else:  # Python 3.6 及更早版本没有 ThreadingHTTPServer
    import socketserver

    class _ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
        daemon_threads = True


class PreviewServer(_ThreadingHTTPServer):
    # Windows 的 SO_REUSEADDR 允许重复绑定同一端口，会掩盖端口占用检测
    allow_reuse_address = os.name != "nt"


PROCESS_TITLE = "md2web-serve"


def set_process_title(title=PROCESS_TITLE):
    """把进程名（/proc/<pid>/comm）改成 md2web-*，方便 ps/pgrep 查找。

    - Linux：通过 libc.prctl(PR_SET_NAME) 修改（ps -o comm / top / pgrep -x 都能看到）
    - Windows：仅设置控制台窗口标题，进程名仍为 python.exe
    - 其它平台：忽略
    """
    name = str(title or PROCESS_TITLE)[:15]
    if sys.platform.startswith("linux"):
        try:
            import ctypes

            for library in ("libc.so.6", "libc.so", "libc.so.7"):
                try:
                    libc = ctypes.CDLL(library, use_errno=True)
                except OSError:
                    continue
                pr_set_name = 15
                if libc.prctl(pr_set_name, ctypes.c_char_p(name.encode("utf-8")), 0, 0, 0) == 0:
                    return True
        except Exception:
            return False
        return False
    if sys.platform.startswith("win"):
        try:
            import ctypes

            ctypes.windll.kernel32.SetConsoleTitleW("md2web")
        except Exception:
            pass
    return False


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description="启动 docs/ 预览或认证编辑服务")
    parser.add_argument(
        "--dir", dest="directory", type=Path, default=ROOT / "docs",
        help="要预览的目录，默认脚本同级的 docs/",
    )
    parser.add_argument("--port", type=int, default=None, help="端口：认证服务默认取配置 server.port，预览默认 8882（0-65535）")
    parser.add_argument(
        "--bind", default=None,
        help="监听地址：认证服务默认取配置 server.bind（默认 127.0.0.1），预览默认 0.0.0.0；局域网访问用 0.0.0.0",
    )
    parser.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    parser.add_argument(
        "--no-build",
        action="store_true",
        help="禁用文档自动构建（启动时仍同步前端 JS/CSS）",
    )
    parser.add_argument(
        "--config", type=Path, default=ROOT / "config" / "server.local.json",
        help="认证编辑服务配置（JSON），默认 config/server.local.json（缺失会自动生成）",
    )
    parser.add_argument(
        "--preview", action="store_true",
        help="只读预览模式（静态站点 + 自动重建 + 本机 AI 代理，写接口一律拒绝）",
    )
    parser.add_argument(
        "--pidfile", type=Path, default=DEFAULT_PIDFILE,
        help="记录本服务实例的 PID 文件，默认 data/serve.pid",
    )
    parser.add_argument(
        "--reset-admin-password", action="store_true",
        help="把本机管理员密码强制恢复为默认 admin（忘记密码时使用；会写入数据库并继续启动服务）",
    )
    parser.add_argument(
        "--svn-command", default=None,
        help="svn 可执行文件（可含参数，如 \"C:/Program Files/.../svn.exe\"）；默认使用 PATH 中的 svn",
    )
    args = parser.parse_args(argv)
    if args.port is not None and not 0 <= args.port <= 65535:
        parser.error("端口必须在 0-65535 之间")
    return args


# ---- 实例管理（只处理本项目自身实例） ----


def read_pidfile(path):
    try:
        text = Path(path).read_text(encoding="utf-8").strip()
    except OSError:
        return None
    return int(text) if text.isdigit() else None


def write_pidfile(path, pid):
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(str(pid), encoding="utf-8")
    return target


def remove_pidfile(path):
    try:
        Path(path).unlink()
    except OSError:
        pass


def process_is_project_serve(pid):
    """判断 PID 是否为本项目 serve.py 进程（跨平台）。"""
    if os.name == "nt":
        script = (
            f"Get-CimInstance Win32_Process -Filter \"ProcessId = {int(pid)}\" | "
            "Select-Object -ExpandProperty CommandLine"
        )
        for executable in ("powershell", "pwsh"):
            try:
                result = subprocess.run(
                    [executable, "-NoProfile", "-NonInteractive", "-Command", script],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    universal_newlines=True,
                    timeout=15,
                )
            except (OSError, subprocess.SubprocessError):
                continue
            text = (result.stdout or "").strip()
            return bool(text) and "serve.py" in text and str(ROOT) in text
        return False
    try:
        cmdline = Path(f"/proc/{int(pid)}/cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "ignore")
    except OSError:
        return False
    return "serve.py" in cmdline and str(ROOT) in cmdline


def default_terminate(pid):
    os.kill(int(pid), signal.SIGTERM)


def manage_instance(pidfile, is_ours=None, terminate=None, log=print):
    """按 pidfile 停止旧的自身实例；不属于本项目则跳过并清理 PID 文件。"""
    pid = read_pidfile(pidfile)
    if pid is None or pid == os.getpid():
        return False
    matcher = is_ours or process_is_project_serve
    killer = terminate or default_terminate
    if matcher(pid):
        try:
            killer(pid)
            log(f"已停止旧的自身实例: PID {pid}")
        except OSError:
            pass
        remove_pidfile(pidfile)
        time.sleep(0.3)
        return True
    log(f"PID 文件记录的进程 {pid} 不属于本服务，跳过终止")
    remove_pidfile(pidfile)
    return False


# ---- 构建与自动重建 ----


def lan_ip():
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.connect(("8.8.8.8", 80))
            return sock.getsockname()[0]
    except OSError:
        return None


def sync_frontend_assets(directory):
    """Refresh shipped JS/CSS on restart without rebuilding server-only repos."""
    docs = Path(directory).resolve()
    source = ROOT / 'web'
    if docs != (ROOT / 'docs').resolve() or not source.is_dir():
        return []
    target = docs / 'lib'
    target.mkdir(parents=True, exist_ok=True)
    changed = []
    for path in sorted(source.iterdir()):
        if not path.is_file() or path.suffix not in ('.js', '.css'):
            continue
        destination = target / path.name
        content = path.read_bytes()
        if destination.is_file() and destination.read_bytes() == content:
            continue
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=str(target), prefix='.frontend-', delete=False) as handle:
                temporary = Path(handle.name)
                handle.write(content)
            os.chmod(str(temporary), (destination.stat().st_mode if destination.exists() else path.stat().st_mode) & 0o777)
            os.replace(str(temporary), str(destination))
            changed.append(path.name)
        finally:
            if temporary is not None and temporary.exists():
                temporary.unlink()
    return changed


def needs_rebuild(directory, config_path=None):
    """判断默认 docs/ 目录是否需要重新构建。

    仅当脚本同级存在 setup_docsify.py、预览目录就是默认 docs/ 时生效。
    以下任一情况返回 True：缺少搜索索引；docs/md 的文件集合与索引不一致
    （新增、删除、重命名）；存在比索引更新的 Markdown（内容修改）。
    """
    setup_script = ROOT / "setup_docsify.py"
    docs_dir = (ROOT / "docs").resolve()
    if not setup_script.exists() or Path(directory).resolve() != docs_dir:
        return False
    md_dir = docs_dir / "md"
    if not md_dir.is_dir():
        return False
    index_path = docs_dir / "html" / "search-index.json"
    if not index_path.exists():
        return True

    current = set()
    folders = set()
    newest_mtime = 0.0
    for raw in folder_sources.walk_paths(md_dir):
        path = Path(raw)
        rel = path.relative_to(md_dir)
        if path.is_dir() and not any(part in {'images', '附件', '回收站'} for part in rel.parts):
            folders.add('md/' + rel.as_posix())
        if not path.is_file() or path.suffix.lower() != ".md":
            continue
        rel = path.relative_to(md_dir)
        if any(part.startswith(".") for part in rel.parts):
            continue
        current.add(f"/md/{rel.as_posix()}")
        try:
            newest_mtime = max(newest_mtime, path.stat().st_mtime)
        except (FileNotFoundError, NotADirectoryError):
            return True

    try:
        index = json.loads(index_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        return True
    indexed = {key for key in index if key.startswith("/md/")}
    if current != indexed:
        return True
    snapshot = docs_dir / 'lib' / 'source-folders.json'
    if snapshot.exists():
        try:
            previous = json.loads(snapshot.read_text(encoding='utf-8'))
            if folders != set(previous['folders']):
                return True
        except (OSError, ValueError, KeyError):
            return True
    if config_path and Path(config_path).is_file() and Path(config_path).stat().st_mtime > index_path.stat().st_mtime:
        return True
    return newest_mtime > index_path.stat().st_mtime


def rebuild(allow_empty=False, config_path=None, reconcile=False):
    """调用 setup_docsify.py 重新构建；失败时提示并继续使用现有产物。"""
    print("[站点重建] 检测到 docs/md 有更新，正在离线构建，详细进度如下。", flush=True)
    command = [sys.executable, '-u', str(ROOT / 'setup_docsify.py'), '--offline']
    if allow_empty:
        command.append('--allow-empty')
    if config_path:
        command.extend(['--config', str(config_path)])
    if reconcile:
        command.append('--reconcile-config')
    with BUILD_LOCK:
        try:
            result = subprocess.run(command, cwd=str(ROOT), timeout=300)
        except subprocess.TimeoutExpired:
            print("[重建失败] 超过 300 秒已停止构建，HTTP 服务继续运行。请检查文档目录/软链接是否可访问。", flush=True)
            return False
    if result.returncode != 0:
        print("[重建失败] 使用现有产物继续服务；若日志提示依赖缺失，请手动运行 python3 setup_docsify.py 补齐离线资源。", flush=True)
    else:
        print("[重建完成] 搜索索引和导航已更新。", flush=True)
    return result.returncode == 0


def rebuild_if_needed(directory, config_path=None, before_build=None):
    """检测到 docs/md 变化时重建，返回是否执行了重建。"""
    if not needs_rebuild(directory, config_path=config_path):
        return False
    if before_build:
        before_build()
    return rebuild(allow_empty=True, config_path=config_path, reconcile=bool(config_path)) is not False


def site_backup_due(last_run, interval_seconds, now=None):
    if not interval_seconds or float(interval_seconds) <= 0:
        return False
    if not last_run:
        return True
    return (now or time.time()) - float(last_run) >= float(interval_seconds)


def start_repo_sync(auth_service, md_dir, interval=15.0):
    """后台按各仓库配置的频率同步 SVN 库；返回停止事件。"""
    stop_event = threading.Event()
    seen_errors = {}

    def logger(message):
        # 同一仓库的错误只提示一次，避免刷屏
        if "失败" in message:
            if seen_errors.get(message):
                return
            seen_errors[message] = True
        print(message)

    last_backup = {"at": 0.0}

    def run():
        while not stop_event.is_set():
            try:
                auth_service.sync_repositories(md_dir, logger=logger)
            except Exception as error:
                print(f"警告: 定时同步 SVN 失败: {error}")
            try:
                from server import code_qa
                for result in code_qa.sync_daily(auth_service, Path(md_dir).parent):
                    if not result['ok']:
                        logger('代码库 %s 每日更新失败，请在管理员 AI 配置中检查' % result['id'])
            except Exception:
                logger('代码库每日同步失败，请检查配置与同步状态文件')
            try:
                settings = (getattr(auth_service, "config", {}) or {}).get("site_backup") or {}
                if settings.get("enabled") and settings.get("url"):
                    if site_backup_due(last_backup["at"], settings.get("interval_seconds")):
                        result = auth_service.backup_site_data(ROOT)
                        last_backup["at"] = time.time()
                        if result.get("updated"):
                            print("已备份网站数据到 SVN：r%s（%s）"
                                  % (result.get("revision"), "、".join(result.get("files") or [])))
            except Exception as error:
                print(f"警告: 网站数据备份失败: {error}")
            stop_event.wait(interval)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return stop_event


def start_document_recorder(auth_service, md_dir, interval=10.0):
    """后台记录 docs/md 的增删改（管理员界面用）；返回停止事件。"""
    stop_event = threading.Event()
    state = {"first": True}

    def run():
        while not stop_event.is_set():
            try:
                auth_service.record_document_snapshot(md_dir)
                state["first"] = False
            except Exception as error:
                print(f"警告: 文档变更记录失败: {error}")
            stop_event.wait(interval)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return stop_event


def start_watcher(directory, interval=2.0, config_path=None, before_build=None):
    """后台轮询 docs/md，有变化时自动重建；返回停止事件。"""
    stop_event = threading.Event()

    def run():
        while not stop_event.is_set():
            try:
                if config_path or before_build:
                    rebuild_if_needed(directory, config_path=config_path, before_build=before_build)
                else:
                    rebuild_if_needed(directory)
            except Exception as error:
                print(f"警告: 自动重建检测失败: {error}")
            stop_event.wait(interval)

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    return stop_event


# ---- 本机 AI 代理（保留，仅 loopback 可用） ----


def split_command(value):
    """拆分 --svn-command：Windows 下保留反斜杠，并支持用双引号包住带空格的路径。"""
    text = str(value or "").strip()
    if not text:
        return ()
    if os.name != "nt":
        return tuple(shlex.split(text))
    parts = []
    current = ""
    quoted = False
    for char in text:
        if char == '"':
            quoted = not quoted
            continue
        if char == " " and not quoted:
            if current:
                parts.append(current)
                current = ""
            continue
        current += char
    if current:
        parts.append(current)
    return tuple(parts)


def is_loopback_host(host):
    host = str(host or "")
    return host in ("::1", "localhost") or host.startswith("127.")


def ai_target_url(raw):
    """校验 AI 接口地址（仅允许 http/https），非法时抛 ValueError。"""
    value = str(raw or "").strip()
    parsed = urllib.parse.urlparse(value)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("AI 接口地址必须是 http/https URL")
    return value


class PreviewHandler(http.server.SimpleHTTPRequestHandler):
    """只读预览：静态文件 + 本机 AI 代理；写接口一律拒绝。

    Python 3.6 的 SimpleHTTPRequestHandler 不支持 directory 参数，
    这里用 translate_path 兼容（3.7+ 走原生实现）。
    """

    def __init__(self, *args, **kwargs):
        directory = kwargs.pop("directory", None)
        self._directory = Path(directory) if directory else None
        if sys.version_info >= (3, 7):
            super().__init__(*args, directory=directory, **kwargs)
        else:
            super().__init__(*args, **kwargs)

    def translate_path(self, path):
        if sys.version_info >= (3, 7) or self._directory is None:
            return super().translate_path(path)
        # 复刻 3.6 实现，只把根目录替换为指定目录
        import posixpath

        path = path.split("?", 1)[0].split("#", 1)[0]
        path = posixpath.normpath(urllib.parse.unquote(path))
        words = [word for word in path.split("/") if word]
        resolved = str(self._directory)
        for word in words:
            drive, word = os.path.splitdrive(word)
            head, word = os.path.split(word)
            if word in (os.curdir, os.pardir):
                continue
            resolved = os.path.join(resolved, word)
        return resolved

    def end_headers(self):
        from server.cache import static_policy
        parsed = urllib.parse.urlparse(self.path)
        if not parsed.path.startswith('/__'):
            version = urllib.parse.parse_qs(parsed.query).get('v', [None])[0]
            self.send_header('Cache-Control', static_policy(Path(self.translate_path(self.path)), version))
        super().end_headers()

    def send_head(self):
        import hashlib
        import io
        from server.cache import is_site_entry, refresh_html_assets
        rel = urllib.parse.unquote(urllib.parse.urlparse(self.path).path).lstrip('/')
        if (rel and is_blocked_static_path(rel)) or (rel and rel.endswith('/')):
            self.send_error(404, 'Not Found')
            return None
        target = Path(self.translate_path(self.path))
        entry = target / 'index.html' if not rel and target.is_dir() else target
        if is_site_entry(rel or 'index.html') and entry.is_file():
            root = Path(self.translate_path('/'))
            body = refresh_html_assets(entry.read_text(encoding='utf-8'), root).encode('utf-8')
            etag = '"' + hashlib.sha256(body).hexdigest()[:24] + '"'
            if self.headers.get('If-None-Match') == etag:
                self.send_response(304)
                self.send_header('ETag', etag)
                self.end_headers()
                return None
            self._static_etag = etag
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            return io.BytesIO(body)
        if target.is_file():
            info = target.stat()
            etag = '"' + hashlib.sha256((str(info.st_mtime_ns) + ':' + str(info.st_size)).encode('ascii')).hexdigest()[:24] + '"'
            if self.headers.get('If-None-Match') == etag:
                self.send_response(304)
                self.send_header('ETag', etag)
                self.end_headers()
                return None
            self._static_etag = etag
        else:
            self._static_etag = None
        return super().send_head()

    def send_response(self, code, message=None):
        super().send_response(code, message)
        if code == 200 and getattr(self, '_static_etag', None):
            self.send_header('ETag', self._static_etag)

    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _client_is_local(self):
        return is_loopback_host(self.client_address[0])

    def do_GET(self):
        rel = urllib.parse.unquote(urllib.parse.urlparse(self.path).path).lstrip("/")
        if rel == '__site/repositories':
            from server.site_catalog import repository_catalog
            from server.config import load_config
            try:
                docs = self._directory or Path.cwd()
                config_path = docs.parent / 'config' / 'server.local.json'
                config = load_config(config_path, docs, allow_incomplete=True) if config_path.is_file() else {}
                self._send_json(200, {'ok': True, 'repositories': repository_catalog(docs, config)})
            except (OSError, ValueError) as error:
                self._send_json(500, {'ok': False, 'error': str(error)})
            return
        if rel == "__reference-web/list":
            from setup_docsify import scan_reference_web
            try:
                self._send_json(200, {"ok": True, "items": scan_reference_web(self._directory or Path.cwd())})
            except OSError as error:
                self._send_json(500, {"ok": False, "error": str(error)})
            return
        if rel and is_blocked_static_path(rel):
            self.send_error(404, "Not Found")
            return
        if rel == "":
            self.path = "/index.html"
        elif rel.endswith("/"):
            self.send_error(404, "Not Found")
            return
        super().do_GET()

    def do_POST(self):
        if self.path.startswith(AI_API_PREFIX):
            self._handle_ai_api()
            return
        if self.path.startswith(WRITE_PREFIXES):
            self._send_json(403, {
                "ok": False,
                "code": "read_only_preview",
                "error": "只读预览：写接口已停用，请使用 --config 启动认证编辑服务",
            })
            return
        self.send_error(405, "Method Not Allowed")

    def _handle_ai_api(self):
        """AI requires the authenticated service and its administrator settings."""
        self._send_json(403, {'ok': False, 'code': 'read_only_preview',
                             'error': '公共 AI 问答需要认证服务，请登录后使用'})


    def log_message(self, fmt, *args):
        if self.path.startswith(AI_API_PREFIX):
            return
        super().log_message(fmt, *args)


def resolve_port(cli_port, config_port=None):
    """端口：命令行优先，其次配置文件（认证服务），最后 8882（预览）。"""
    if cli_port is not None:
        return int(cli_port)
    if config_port is not None:
        return int(config_port)
    return 8882


def resolve_bind(cli_bind, config_bind=None):
    """监听地址：命令行优先，其次配置文件（认证服务），最后 0.0.0.0（预览）。"""
    value = cli_bind if cli_bind else config_bind
    value = str(value or "").strip()
    return value or "0.0.0.0"


def homepage_ready(bind, port):
    """直接请求首页，不使用代理或启动日志判断 HTTP 服务是否已就绪。"""
    host = "127.0.0.1" if bind in ("", "0.0.0.0") else ("::1" if bind == "::" else bind)
    if ":" in host and not host.startswith("["):
        host = "[" + host + "]"
    try:
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with opener.open("http://%s:%s/index.html" % (host, port), timeout=1) as response:
            body = response.read(1024).lower()
            return response.getcode() == 200 and (b"<html" in body or b"<!doctype html" in body)
    except (OSError, ValueError, urllib.error.URLError):
        return False


def start_readiness_notice(bind, port, started_at):
    """在监听成功之后启动探测，首页真正响应时只输出一次完成日志。"""
    stop = threading.Event()
    def check():
        while not stop.wait(0.5):
            if homepage_ready(bind, port):
                print("[初始化完成] %s 首页 index.html 已可访问，耗时 %.1f 秒。" %
                      (time.strftime("%Y-%m-%d %H:%M:%S"), time.monotonic() - started_at), flush=True)
                return
    thread = threading.Thread(target=check, daemon=True)
    thread.start()
    return stop, thread


def _is_usable_ipv4(address):
    return bool(address) and not address.startswith("127.") and address != "0.0.0.0"


# docker0/virbr0/br-xxx/veth 等虚拟网卡地址在局域网内通常不可达，仅用于提示
VIRTUAL_INTERFACE_PREFIXES = ("docker", "veth", "virbr", "br-", "tun", "tap", "vmnet", "vboxnet", "dummy")


def is_virtual_interface(name):
    """判断网卡名是否常见虚拟网卡（docker/virbr/veth…）。"""
    name = (name or "").strip().lower()
    if not name:
        return False
    for prefix in VIRTUAL_INTERFACE_PREFIXES:
        if name.startswith(prefix):
            return True
    return False


def parse_ip_addr_output(text):
    """解析 `ip -4 -o addr show` 输出 → [(网卡名, IPv4)]（跳过回环）。"""
    entries = []
    for line in (text or "").splitlines():
        fields = line.split()
        if len(fields) < 4 or fields[2] != "inet":
            continue
        name = fields[1].split("@")[0]
        address = fields[3].split("/")[0]
        if _is_usable_ipv4(address):
            entries.append((name, address))
    return entries


def parse_active_firewall_zones(text):
    """解析 `firewall-cmd --get-active-zones` 输出 → zone 名列表。"""
    zones = []
    for line in (text or "").splitlines():
        if not line.strip() or line.startswith((" ", "\t")):
            continue
        name = line.split()[0].strip()
        if name and name not in zones:
            zones.append(name)
    return zones


def _socket_ipv4_addresses():
    """回退方案：hostname 解析 / UDP 探测（多 IP 机器可能只拿到一个地址）。"""
    entries = []
    try:
        for address in socket.gethostbyname_ex(socket.gethostname())[2]:
            if _is_usable_ipv4(address):
                entries.append(("", address))
    except (OSError, socket.error):
        pass
    if not entries:
        probe = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            probe.connect(("10.255.255.255", 1))
            address = probe.getsockname()[0]
            if _is_usable_ipv4(address):
                entries.append(("", address))
        except (OSError, socket.error):
            pass
        finally:
            probe.close()
    return entries


def local_ipv4_entries():
    """本机非回环 IPv4 → [(网卡名, 地址)]：物理网卡在前、虚拟网卡在后。

    Linux 优先读 `ip -4 -o addr show`（多网卡机器能拿到全部地址），
    其次 `hostname -I`，最后回退 socket 解析（可能只有一个地址）。
    """
    entries = []
    output = _command_output(["ip", "-4", "-o", "addr", "show"])
    if output:
        entries = parse_ip_addr_output(output)
    if not entries:
        output = _command_output(["hostname", "-I"])
        if output:
            for address in output.split():
                if _is_usable_ipv4(address):
                    entries.append(("", address))
    if not entries:
        entries = _socket_ipv4_addresses()
    unique = []
    seen = set()
    for name, address in entries:
        if address in seen:
            continue
        seen.add(address)
        unique.append((name, address))
    physical = sorted([item for item in unique if not is_virtual_interface(item[0])],
                      key=lambda item: item[1])
    virtual = sorted([item for item in unique if is_virtual_interface(item[0])],
                     key=lambda item: item[1])
    return physical + virtual


def local_ipv4_addresses():
    """本机局域网 IPv4 列表（不发起真实网络流量）。"""
    return [address for _, address in local_ipv4_entries()]


def access_urls(bind, port):
    """返回 (本机地址, 其他可访问地址)：0.0.0.0 时给出局域网 IP。"""
    local = "http://localhost:%d" % port
    others = []
    if is_loopback_host(bind):
        return local, others
    if bind in ("0.0.0.0", "::", "*"):
        for address in local_ipv4_addresses():
            others.append("http://%s:%d" % (address, port))
    else:
        others.append("http://%s:%d" % (bind, port))
    return local, others


def _command_output(command, timeout=3):
    """执行只读检测命令并返回输出（失败或超时返回 None）。"""
    if not sys.platform.startswith("linux"):
        return None
    try:
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
    except (OSError, ValueError):
        return None
    try:
        output, _ = process.communicate(timeout=timeout)
    except Exception:
        try:
            process.kill()
            process.communicate()
        except Exception:
            pass
        return None
    if process.returncode != 0:
        return None
    return (output or b"").decode("utf-8", "replace")


def firewall_hint_lines(port):
    """按本机防火墙实际情况给出放行命令（firewalld 多网卡时按 zone 提示）。"""
    state = _command_output(["firewall-cmd", "--state"])
    if state and "running" in state:
        lines = ["检测到 firewalld 正在运行，需要用 root 放行端口（按网卡所属 zone 生效，多网卡机器每个 zone 都要放行）：",
                 "      sudo firewall-cmd --add-port=%d/tcp --permanent && sudo firewall-cmd --reload" % port,
                 "      查看网卡与 zone：sudo firewall-cmd --get-active-zones"]
        zones = parse_active_firewall_zones(_command_output(["firewall-cmd", "--get-active-zones"]))
        if zones:
            lines.append("      当前活动 zone：" + ", ".join(zones))
            for zone in zones:
                lines.append("      sudo firewall-cmd --zone=%s --add-port=%d/tcp --permanent" % (zone, port))
            lines.append("      sudo firewall-cmd --reload")
        return lines
    status = _command_output(["ufw", "status"])
    if status and status.strip().lower().startswith("status: active"):
        return ["检测到 ufw 已启用，需要放行端口：",
                "      sudo ufw allow %d/tcp" % port]
    return ["若局域网打不开：确认服务器防火墙已放行端口，例如",
            "      RHEL/CentOS 7（root）: sudo firewall-cmd --add-port=%d/tcp --permanent && sudo firewall-cmd --reload" % port,
            "      Ubuntu/Debian: sudo ufw allow %d/tcp" % port]


def print_access_hints(bind, port, config_path=None):
    """打印可访问地址；局域网监听时给出放行端口命令，本机监听时提示如何开放。"""
    local, others = access_urls(bind, port)
    print("本机访问: " + local)
    for url in others:
        print("局域网访问: " + url)
    wildcard = bind in ("0.0.0.0", "::", "*")
    if others:
        for line in firewall_hint_lines(port):
            print("  " + line if not line.startswith("      ") else "  " + line.strip())
        if wildcard:
            print("  提示: 已监听所有网卡（局域网内均可访问登录页），仅本机使用请加 --bind 127.0.0.1")
            virtual = [address for name, address in local_ipv4_entries() if is_virtual_interface(name)]
            if virtual:
                print("  注意: %s 来自虚拟网卡（docker/virbr 等），局域网内通常不可访问，请用物理网卡地址。"
                      % ", ".join(virtual))
        else:
            missing = [address for address in local_ipv4_addresses() if address != bind]
            if missing:
                target = ("把 %s 的 server.bind 改为 '0.0.0.0'" % config_path) if config_path else "把配置 server.bind 改为 '0.0.0.0'"
                print("  注意: 当前只监听 %s，本机其它地址（%s）用同一端口打不开；" % (bind, ", ".join(missing)))
                print("        需要所有地址都能访问请用 --bind 0.0.0.0（或%s）" % target)
    elif is_loopback_host(bind):
        print("当前仅本机可访问；需要局域网访问请加 --bind 0.0.0.0"
              + ("，或把 %s 的 server.bind 改为 '0.0.0.0'" % config_path if config_path else "（或修改配置 server.bind）"))


def make_server(directory, bind, port):
    """从 port 起连续尝试 20 个端口，返回 (server, 实际端口)。"""
    handler = functools.partial(PreviewHandler, directory=str(directory))
    last = min(port + 20, 65536)
    for candidate in range(port, last):
        try:
            server = PreviewServer((bind, candidate), handler)
        except OSError as error:
            if error.errno != errno.EADDRINUSE:
                raise SystemExit(f"错误: 无法监听 {bind}:{candidate} ({error})")
            continue
        return server, server.server_address[1]
    raise SystemExit(f"错误: 端口 {port}-{last - 1} 都被占用")


# ---- 认证编辑服务 ----


def run_authenticated_service(args, directory):
    """按配置启动 Flask + Waitress 认证编辑服务。"""
    try:
        from server import database, config_profiles
        from server.app import create_app
        from server.auth import AuthService
        from server.config import ConfigError, default_config, ensure_secret_key, load_config, save_config, reconcile_deleted_folders
        from server.content_lock import serialized
        from server.svn import SvnClient
        from waitress import create_server as waitress_create_server
    except (ModuleNotFoundError, ImportError) as error:
        print("警告: 未安装认证编辑服务依赖（缺少 " + str(error.name) + "），已降级为只读预览。")
        print("  当前解释器: Python " + ".".join(str(v) for v in sys.version_info[:3]))
        print("  离线安装（推荐）: python3 -m pip install --user --no-index --find-links server/wheels -r server/requirements.txt")
        print("  联网安装: python3 -m pip install --user -r server/requirements.txt")
        print("  系统目录权限不足时加 --user；必要时用 sudo；pip 过旧先执行: python3 -m pip install --user --upgrade \"pip<22\"")
        args.preview = True
        return None

    config_path = Path(args.config)
    if config_profiles.recover_runtime(config_path, directory):
        print('已从私有备份恢复服务配置和默认配置方案。')
    if not config_path.exists():
        try:
            save_config(config_path, default_config(), directory, sync_profiles=False)
        except ConfigError as error:
            raise SystemExit(f"错误: {error}")
        print(f"已生成默认配置: {config_path}（SVN 认证路径与仓库映射可在网页「设置」中填写）")
    try:
        config = load_config(config_path, directory, allow_incomplete=True)
        config = config_profiles.initialize(config, directory)
        report = reconcile_deleted_folders(config, directory)
        if report['changed']:
            print('已清理手动删除目录的配置：' + '、'.join(report['repositories'] + report['folderGroups']))
        config = ensure_secret_key(config, directory)
    except ConfigError as error:
        raise SystemExit(f"错误: {error}")

    database_path = config["storage"]["database"]
    workspaces = config["storage"]["workspaces"]
    workspaces.mkdir(parents=True, exist_ok=True)
    conn = database.connect(database_path)
    database.migrate(conn)
    if database.ensure_admin(conn):
        print("已创建默认管理员账号: admin / admin（请在网页「设置」中尽快修改密码）")
    if args.reset_admin_password:
        reset_user = database.reset_admin_password(conn)
        if reset_user is None:
            database.ensure_admin(conn)
            reset_user = database.reset_admin_password(conn)
        print(f"已强制恢复管理员密码: {reset_user or 'admin'} / admin（请登录后立即修改）")

    svn_client = SvnClient(command=split_command(args.svn_command) if args.svn_command else ("svn",))
    try:
        transport = svn_client.password_transport()
    except Exception:  # svn 不存在/不可用时不阻塞启动，登录时再给出明确错误
        transport = None
    if transport == "argv":
        print("提示: 当前 svn 客户端不支持 --password-from-stdin，将用命令行参数传递口令（仅本机可见，建议升级 svn 1.10+）")
    auth_service = AuthService(conn, svn_client, config)
    auth_service.on_startup()
    auth_service.enable_config_profiles(directory)
    # resolve() checks each persisted identity against the current authentication source.
    # A local recovery administrator is not evidence of a changed SVN source.

    docs_dir = directory if (directory / "index.html").exists() else ROOT / "docs"
    rebuild_lock = threading.Lock()

    @serialized
    def reconcile_live_folders():
        report = reconcile_deleted_folders(config, docs_dir)
        if report['changed']:
            auth_service.on_config_changed()
            print('已清理手动删除目录的配置：' + '、'.join(report['repositories'] + report['folderGroups']))

    @serialized
    def rebuild_sites():
        """配置变更后重建站点（多仓库入口页/总览页需要重新生成）。"""
        if not (ROOT / "setup_docsify.py").exists():
            return
        with rebuild_lock:
            try:
                reconcile_live_folders()
                if rebuild(allow_empty=True, config_path=config_path, reconcile=True) is False:
                    return False
                print("配置已变更：站点已按新的仓库映射重建（含各仓库入口页与总览页）")
            except Exception as error:
                print(f"警告: 配置变更后重建失败: {error}")
                return False

    app = create_app(config, conn, auth_service, docs_dir, on_config_changed=rebuild_sites)

    stop_watcher = None
    stop_recorder = None
    if not args.no_build and (ROOT / "setup_docsify.py").exists():
        stop_watcher = start_watcher(docs_dir, config_path=config_path, before_build=reconcile_live_folders)
        print("已开启后台自动重建：先提供已有站点访问，索引和导航在重建完成后自动更新。", flush=True)
    try:
        stop_recorder = start_document_recorder(auth_service, docs_dir / "md")
    except Exception as error:
        print(f"警告: 无法启动文档变更记录: {error}")
    stop_sync = None
    try:
        stop_sync = start_repo_sync(auth_service, docs_dir / "md")
        intervals = [repo.get("sync_interval") for repo in config.get("repositories") or []]
        if config.get("repositories"):
            print("已开启 SVN 定时同步：按各仓库配置的频率拉取更新（仓库行里的「更新频率」，0 表示不自动同步）")
    except Exception as error:
        print(f"警告: 无法启动 SVN 定时同步: {error}")

    bind = resolve_bind(args.bind, config["server"]["bind"])
    port = resolve_port(args.port, config["server"]["port"])
    print(f"认证编辑服务: http://{bind}:{port}")
    print_access_hints(bind, port, args.config)
    if config["auth"]["url"]:
        print(f"SVN 认证地址: {config['auth']['url']}")
    else:
        print("SVN 认证地址: 未配置（请在网页右上角/侧栏「设置」中用 admin 登录后填写）")
    print(f"数据库: {database_path}")
    print(f"数据库兼容目标: SQLite {database.SQLITE_COMPAT_TARGET}（Windows 与 RHEL7 可直接共用 data/）")
    print(f"工作副本目录: {workspaces}")
    print("匿名可阅读；写接口要求 SVN 账号登录（阶段一实现登录边界）")
    if not args.no_browser:
        timer = threading.Timer(0.5, webbrowser.open, args=(f"http://127.0.0.1:{port}",))
        timer.daemon = True
        timer.start()
    http_server = None
    stop_ready = None
    try:
        print("[初始化中] 正在监听端口并检查首页，请等待“初始化完成”提示。", flush=True)
        http_server = waitress_create_server(app, host=bind, port=port, threads=8)
        stop_ready, _ = start_readiness_notice(bind, http_server.effective_port,
                                              getattr(args, "started_at", time.monotonic()))
        http_server.run()
    except KeyboardInterrupt:
        print("\n已停止")
    except OSError as error:
        if getattr(error, "errno", None) in (errno.EADDRINUSE, 10048):
            print("错误: 端口 " + str(port) + " 已被占用（可能有另一个服务实例在运行）。")
            print("  请关闭占用该端口的程序，或修改配置中的 server.port；"
                  "重复启动本脚本时会先按 pidfile 关闭自己的旧实例。")
        else:
            print("错误: 无法在 " + bind + ":" + str(port) + " 启动服务: " + str(error))
    finally:
        if stop_ready is not None:
            stop_ready.set()
        if http_server is not None:
            http_server.close()
        if stop_watcher is not None:
            stop_watcher.set()
        if stop_recorder is not None:
            stop_recorder.set()
        if stop_sync is not None:
            stop_sync.set()
        conn.close()


REEXEC_ENV = "MD2WEB_AUTH_REEXEC"


def auth_dependencies_available():
    """当前解释器是否具备认证编辑服务依赖（Flask + Waitress）。"""
    try:
        import flask  # noqa: F401
        import waitress  # noqa: F401
    except (ImportError, ModuleNotFoundError):
        return False
    return True


def _auth_candidate_executables():
    """按 PATH 顺序列出候选 Python 解释器（排除当前解释器）。"""
    current = os.path.normcase(os.path.abspath(sys.executable))
    names = ["python3.12", "python3.11", "python3.10", "python3.9", "python3.8",
             "python3.7", "python3.6", "python3", "python"]
    if os.name == "nt":
        names = [name + ".exe" for name in names]
    seen = {current}
    for directory in (os.environ.get("PATH") or "").split(os.pathsep):
        directory = directory.strip().strip('"')
        if not directory:
            continue
        for name in names:
            candidate = os.path.join(directory, name)
            try:
                key = os.path.normcase(os.path.abspath(candidate))
            except OSError:
                continue
            if key in seen or not os.path.isfile(candidate):
                continue
            seen.add(key)
            yield candidate


def _candidate_has_auth_dependencies(candidate):
    try:
        result = subprocess.run(
            [candidate, "-c", "import flask, waitress"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return result.returncode == 0


def reexec_with_auth_python(argv=None):
    """当前 Python 缺少认证服务依赖时，改用 PATH 中已装好依赖的 Python 重启认证服务。

    避免默认 `python`（如 3.13 无 Flask）静默降级为只读预览后，页面登录始终失败。
    """
    if os.environ.get(REEXEC_ENV) or auth_dependencies_available():
        return False
    for candidate in _auth_candidate_executables():
        if not _candidate_has_auth_dependencies(candidate):
            continue
        print("提示: 当前 Python（%s）缺少认证编辑服务依赖，改用 %s 启动认证编辑服务..."
              % (sys.executable, candidate), flush=True)
        arguments = list(argv) if argv is not None else sys.argv[1:]
        os.environ[REEXEC_ENV] = "1"
        os.execv(candidate, [candidate, str(Path(__file__).resolve())] + arguments)
    return False


def main(argv=None):
    if sys.version_info < (3, 6):
        raise SystemExit("错误: 需要 Python 3.6 及以上（当前 "
                         + ".".join(str(v) for v in sys.version_info[:3]) + "）")
    args = parse_args(argv)
    if not args.preview and argv is None:
        reexec_with_auth_python(None)
    args.started_at = time.monotonic()
    print("[初始化开始] %s 正在准备配置、数据库及站点文件，完成前网页可能暂时无法访问，请稍候。" %
          time.strftime("%Y-%m-%d %H:%M:%S"), flush=True)
    directory = args.directory.expanduser().resolve()
    if (not (directory / "index.html").is_file() and not args.no_build
            and directory == (ROOT / "docs").resolve()
            and (ROOT / "setup_docsify.py").is_file()):
        print("首页缺失，正在自动重建站点...")
        rebuild(allow_empty=True, config_path=None if args.preview else args.config,
                reconcile=not args.preview)
    if not (directory / "index.html").exists():
        raise SystemExit(f"错误: {directory} 下没有 index.html，请先运行 python setup_docsify.py")

    print("Python: " + sys.version.split()[0] + " (" + sys.executable + ")")
    if set_process_title():
        print("进程名: " + PROCESS_TITLE + "（Linux 下可用 pgrep -af md2web 或 ps -ef | grep md2web 查找）")

    manage_instance(args.pidfile)
    try:
        updated = sync_frontend_assets(directory)
    except OSError as error:
        raise SystemExit('前端资源同步失败，请检查 docs/lib 写权限：' + str(error))
    if updated:
        print('已更新前端资源：' + '、'.join(updated), flush=True)
    write_pidfile(args.pidfile, os.getpid())

    if not args.preview:
        run_authenticated_service(args, directory)
        if not args.preview:
            remove_pidfile(args.pidfile)
            return
        print("已切换到只读预览模式。")

    if (ROOT / "setup_docsify.py").exists() and not args.no_build:
        stop_watcher = start_watcher(directory)
        print("已开启自动重建：docs/md 有新增/删除/修改时会自动重建（每 2 秒检测）")
    else:
        stop_watcher = None

    bind = resolve_bind(args.bind)
    server, port = make_server(directory, bind, resolve_port(args.port))
    print(f"预览目录: {directory}")
    print_access_hints(bind, port)
    print("模式: 只读预览（写接口已停用；认证编辑去掉 --preview 即可）")
    if not args.no_browser:
        timer = threading.Timer(0.5, webbrowser.open, args=(f"http://localhost:{port}",))
        timer.daemon = True
        timer.start()
    stop_ready, _ = start_readiness_notice(bind, port, args.started_at)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
    finally:
        stop_ready.set()
        if stop_watcher is not None:
            stop_watcher.set()
        server.server_close()
        remove_pidfile(args.pidfile)


if __name__ == "__main__":
    main()
