"""配置加载、校验与保存：路径/URL/仓库身份都在这里被验证。

- `allow_incomplete=True` 允许首次部署时配置为空（先启动服务，再由管理员在网页设置里填写）。
- 保存使用与加载同一套校验，并原子替换配置文件。
"""

import json
import os
import re
import math
import tempfile
from pathlib import Path

from .secrets import generate_key

DEFAULT_SESSION_HOURS = 8
DEFAULT_IDLE_MINUTES = 30
DEFAULT_SYNC_INTERVAL = 120
ALLOWED_URL_SCHEMES = ("http", "https")
URL_RE = re.compile(r"^https?://[^\s/]+/", re.IGNORECASE)
# AI 配置只保留 Claude 命令/目录/代码库；旧 API/Key/模型字段已移除。
AI_FIELDS = ("claude",)

# 网页「服务设置」弹窗只编辑仓库的部分字段（SVN 地址、凭据分组、更新频率），
# 整体回传时若缺少来源类型/权限等字段，必须沿用磁盘上的既有值：
# 否则本地/软链接仓库会被当成 SVN 仓库校验（url 为空 → repositories[i].url 不能为空），
# 只读仓库的权限也会被静默重置为可写。
REPOSITORY_INHERITED_FIELDS = (
    ("sourceMode", "source_mode"),
    ("linkTarget", "link_target"),
    ("displayName",),
    ("entrySlug",),
    ("group",),
    ("readOnly",),
    ("allowCommit",),
)


class ConfigError(Exception):
    """配置错误：信息面向管理员，不得包含任何秘密。"""


def _clean_mount(value):
    raw = str(value or "").strip().replace("\\", "/")
    if not raw:
        raise ConfigError("repository.mount 不能为空")
    if raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        raise ConfigError(f"repository.mount 必须是 docs/ 下的相对路径: {value}")
    parts = [part for part in raw.split("/") if part not in ("", ".")]
    if not parts or any(part == ".." for part in parts):
        raise ConfigError(f"repository.mount 不能包含 .. : {value}")
    if any(part.startswith(".") for part in parts):
        raise ConfigError(f"repository.mount 不能包含隐藏目录: {value}")
    # 兼容旧配置/用户只填文件夹名：统一规范为 md/... （folderGroups 键同样要求 md/ 前缀）
    if parts[0] != "md":
        parts.insert(0, "md")
    return "/".join(parts)


def _check_url(value, label):
    text = str(value or "").strip()
    if not text:
        raise ConfigError(f"{label} 不能为空")
    if not URL_RE.match(text):
        raise ConfigError(f"{label} 必须是 http/https URL（不支持 file:// 或 svn+ssh://）: {text}")
    scheme = text.split(":", 1)[0].lower()
    if scheme not in ALLOWED_URL_SCHEMES:
        raise ConfigError(f"{label} 只支持 http/https: {text}")
    return text


def _repo_page_name(repo_id):
    """与 setup_docsify.repo_page_name 保持一致的仓库/文件夹入口页命名。"""
    safe = re.sub("[^0-9A-Za-z._\\-\u3400-\u4dbf\u4e00-\u9fff]+", "-",
                  str(repo_id or "")).strip("-") or "repo"
    return "index_" + safe + ".html"


def _normalize_entry_page(value, repo_id):
    """校验入口页配置：兼容 html/index_X.html 与 index_X.html，统一存文件名。"""
    expected = _repo_page_name(repo_id)
    text = str(value or expected).strip()
    if text.startswith("html/"):
        text = text[len("html/"):]
    if text != expected:
        raise ConfigError("gtFeedback.aiDocs.entryPage 必须为 %s" % expected)
    return expected


def _parse_gt_feedback(raw):
    """解析 gtFeedback 配置；缺省时使用设计文档约定的 GT_知识库 / AI文档 默认值。"""
    if not isinstance(raw, dict):
        raise ConfigError("gtFeedback 必须是 JSON 对象")
    import ipaddress
    docs_raw = raw.get("aiDocs")
    if docs_raw is None:
        docs_raw = {}
    if not isinstance(docs_raw, dict):
        raise ConfigError("gtFeedback.aiDocs 必须是 JSON 对象")
    repository_id = str(docs_raw.get("repositoryId") or "GT_知识库").strip()[:120]
    if not repository_id:
        raise ConfigError("gtFeedback.aiDocs.repositoryId 不能为空")
    mount = _clean_mount(docs_raw.get("mount") or "md/GT_知识库/AI文档")
    if mount == "md" or not mount.startswith("md/"):
        raise ConfigError("gtFeedback.aiDocs.mount 必须是 md/ 下的子目录")
    entry_page = _normalize_entry_page(docs_raw.get("entryPage"), repository_id)
    max_bytes = docs_raw.get("maxBytes", 2 * 1024 * 1024)
    from . import documents as server_documents
    if (isinstance(max_bytes, bool) or not isinstance(max_bytes, int)
            or not 1024 <= max_bytes <= server_documents.MD_MAX_BODY):
        raise ConfigError("gtFeedback.aiDocs.maxBytes 必须是 1024 到 %d 之间的整数"
                          % server_documents.MD_MAX_BODY)
    offset = docs_raw.get("timezoneOffsetMinutes", 480)
    if isinstance(offset, bool) or not isinstance(offset, int) or not -720 <= offset <= 840:
        raise ConfigError("gtFeedback.aiDocs.timezoneOffsetMinutes 必须在 -720 到 840 之间")
    proxies = []
    proxies_raw = docs_raw.get("trustedProxies")
    if proxies_raw is None:
        proxies_raw = []
    if not isinstance(proxies_raw, list):
        raise ConfigError("gtFeedback.aiDocs.trustedProxies 必须是数组")
    for item in proxies_raw:
        text = str(item or "").strip()
        if not text:
            continue
        try:
            ipaddress.ip_network(text, strict=False)
        except ValueError:
            raise ConfigError("gtFeedback.aiDocs.trustedProxies 含非法 IP/CIDR: %s" % text)
        proxies.append(text)
    limits = {}
    for key, default in (("feedbackPer10Min", 10), ("mdPerHour", 3)):
        val = docs_raw.get(key, default)
        if isinstance(val, bool) or not isinstance(val, int) or not 0 <= val <= 100000:
            raise ConfigError("gtFeedback.aiDocs.%s 必须是非负整数" % key)
        limits[key] = val
    public_base = str(raw.get("publicBaseUrl") or "").strip().rstrip("/")
    if public_base:
        if not re.match(r"^https?://[^\s/]+(?:/[^\s]*)?$", public_base, re.IGNORECASE):
            raise ConfigError("gtFeedback.publicBaseUrl 必须为空或 http/https URL")
    return {
        "enabled": bool(raw.get("enabled", True)),
        "public_base_url": public_base,
        "ai_docs": {
            "enabled": bool(docs_raw.get("enabled", True)),
            "repository_id": repository_id,
            "mount": mount,
            "entry_page": entry_page,
            "max_bytes": max_bytes,
            "allow_subfolders": bool(docs_raw.get("allowSubfolders", False)),
            "partition_by_month": bool(docs_raw.get("partitionByMonth", True)),
            "metadata_banner": bool(docs_raw.get("metadataBanner", True)),
            "timezone_offset_minutes": offset,
            "trusted_proxies": proxies,
            "record_forwarded_for": bool(docs_raw.get("recordForwardedFor", False)),
            "feedback_per_10_min": limits["feedbackPer10Min"],
            "md_per_hour": limits["mdPerHour"],
        },
    }


def _gt_feedback_to_json(cfg):
    cfg = cfg or {}
    docs = cfg.get("ai_docs") or {}
    return {
        "enabled": bool(cfg.get("enabled", True)),
        "publicBaseUrl": cfg.get("public_base_url", ""),
        "aiDocs": {
            "enabled": bool(docs.get("enabled", True)),
            "repositoryId": docs.get("repository_id", "GT_知识库"),
            "mount": docs.get("mount", "md/GT_知识库/AI文档"),
            "entryPage": docs.get("entry_page", _repo_page_name(docs.get("repository_id", "GT_知识库"))),
            "maxBytes": docs.get("max_bytes", 2 * 1024 * 1024),
            "allowSubfolders": bool(docs.get("allow_subfolders", False)),
            "partitionByMonth": bool(docs.get("partition_by_month", True)),
            "metadataBanner": bool(docs.get("metadata_banner", True)),
            "timezoneOffsetMinutes": docs.get("timezone_offset_minutes", 480),
            "trustedProxies": list(docs.get("trusted_proxies") or []),
            "recordForwardedFor": bool(docs.get("record_forwarded_for", False)),
            "feedbackPer10Min": docs.get("feedback_per_10_min", 10),
            "mdPerHour": docs.get("md_per_hour", 3),
        },
    }


def _resolve_path(base, value, label, docs_dir):
    raw = str(value or "").strip()
    if not raw:
        raise ConfigError(f"{label} 不能为空")
    path = Path(raw)
    resolved = (base / path).resolve() if not path.is_absolute() else path.resolve()
    docs = Path(docs_dir).resolve()
    if resolved == docs or docs in resolved.parents:
        raise ConfigError(f"{label} 不能放在 docs/ 内（会随站点分发）: {resolved}")
    return resolved


def _resolve_link_target(base, value, docs_dir):
    """解析并校验软链接目标：相对路径按配置文件目录解析，禁止指向/包含 docs 或 md。"""
    raw = str(value or "").strip()
    if not raw:
        raise ConfigError("repositories[].linkTarget 不能为空（软链接必须填写目标目录）")
    if raw.startswith("\\\\") or raw.startswith("//"):
        raise ConfigError("linkTarget 不支持 UNC 网络路径，请先挂载为本地目录: %s" % raw)
    path = Path(raw)
    resolved = (base / path).resolve() if not path.is_absolute() else path.resolve()
    docs = Path(docs_dir).resolve()
    if resolved == docs or docs in resolved.parents:
        raise ConfigError("linkTarget 不能放在 docs/ 内（会随站点分发）: %s" % resolved)
    md_root = docs / "md"
    if resolved == md_root or md_root in resolved.parents:
        raise ConfigError("linkTarget 不能位于 md 目录内: %s" % resolved)
    if resolved in md_root.parents:
        raise ConfigError("linkTarget 不能包含 md 目录（会造成递归收录）: %s" % resolved)
    return str(resolved)


def load_config(path, docs_dir, allow_incomplete=False, create_mounts=False):
    """读取并校验配置；路径相对配置文件目录解析。

    create_mounts=True 时（仅保存配置走这里）为配置的本地/SVN 仓库创建空挂载目录，
    让配置页新建仓库后入口页立即可打开；读取/启动不产生建目录副作用。
    """
    config_path = Path(path)
    if not config_path.is_file():
        if allow_incomplete:
            raw = {}
        else:
            raise ConfigError(f"配置文件不存在: {config_path}")
    else:
        try:
            raw = json.loads(config_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as error:
            raise ConfigError(f"配置文件不是有效 JSON: {error}") from error
        if not isinstance(raw, dict):
            raise ConfigError("配置文件必须是 JSON 对象")
    base = config_path.resolve().parent
    credentials = raw.get('credentials')
    if credentials is not None:
        if not isinstance(credentials, dict):
            raise ConfigError('credentials 必须是账号配置对象')
        for key, value in credentials.items():
            if not isinstance(value, dict) or set(value) - {'username', 'password'}:
                raise ConfigError('credentials 条目仅支持 username 和 password')
            if not all(isinstance(value.get(field, ''), str) for field in ('username', 'password')):
                raise ConfigError('同步账号和密码必须是字符串')

    security_raw = raw.get("security") or {}
    secret_key = str(security_raw.get("secretKey") or "").strip()
    secret_generated = False
    if not secret_key:
        secret_key = generate_key()
        secret_generated = True

    server_raw = raw.get("server") or {}
    bind = str(server_raw.get("bind") or "0.0.0.0").strip()
    if not bind:
        raise ConfigError("server.bind 不能为空")
    port = server_raw.get("port", 8882)
    if not isinstance(port, int) or not 0 <= port <= 65535:
        raise ConfigError("server.port 必须在 0-65535 之间")
    secure_cookies = bool(server_raw.get("secure_cookies", False))

    auth_raw = raw.get("auth") or {}
    auth_value = str(auth_raw.get("url") or "").strip()
    if not auth_value:
        if not allow_incomplete:
            raise ConfigError("auth.url 不能为空")
        auth_url = ""
    else:
        auth_url = _check_url(auth_value, "auth.url")
    credential_group = str(auth_raw.get("credential_group") or "default").strip() or "default"
    session_hours = auth_raw.get("session_hours", DEFAULT_SESSION_HOURS)
    idle_minutes = auth_raw.get("idle_minutes", DEFAULT_IDLE_MINUTES)
    for label, value in (("session_hours", session_hours), ("idle_minutes", idle_minutes)):
        if not isinstance(value, (int, float)) or value <= 0:
            raise ConfigError(f"auth.{label} 必须是正数")

    storage_raw = raw.get("storage") or {}
    database_raw = str(storage_raw.get("database") or "../data/md2web.sqlite3").strip()
    workspaces_raw = str(storage_raw.get("workspaces") or "../data/workspaces").strip()
    database = _resolve_path(base, database_raw, "storage.database", docs_dir)
    workspaces = _resolve_path(base, workspaces_raw, "storage.workspaces", docs_dir)

    folder_groups_raw = raw.get("folderGroups") or {}
    if not isinstance(folder_groups_raw, dict):
        raise ConfigError("folderGroups 必须是对象（md/<文件夹> → 分组名）")
    folder_groups = {}
    for key, value in folder_groups_raw.items():
        mount = str(key or "").strip().strip("/")
        group = str(value or "").strip()
        if not mount or not group:
            continue
        if not mount.startswith("md/"):
            raise ConfigError("folderGroups 的键必须是 md/ 下的文件夹：" + mount)
        folder_groups[mount] = group[:60]

    site_raw = raw.get("siteBackup") or {}
    site_interval = site_raw.get("intervalSeconds", 3600)
    if not isinstance(site_interval, (int, float)) or site_interval < 0:
        raise ConfigError("siteBackup.intervalSeconds 必须是不小于 0 的数值（0 表示不自动备份）")
    site_url = str(site_raw.get("url") or "").strip()
    if site_url:
        site_url = _check_url(site_url, "siteBackup.url")
    site_backup = {
        "enabled": bool(site_raw.get("enabled", bool(site_url))),
        "url": site_url,
        "interval_seconds": float(site_interval),
        "include": [str(item).strip().strip("/") for item in (site_raw.get("include") or ["docs"]) if str(item).strip()],
        "message": str(site_raw.get("message") or "site backup").strip()[:200],
    }

    sync_raw = raw.get("sync") or {}
    interval = sync_raw.get("interval_seconds", DEFAULT_SYNC_INTERVAL)
    if not isinstance(interval, (int, float)) or interval < 10:
        raise ConfigError("sync.interval_seconds 必须是不小于 10 的数值")

    repositories = []
    seen_ids = set()
    seen_mounts = set()
    for index, item in enumerate(raw.get("repositories") or []):
        if not isinstance(item, dict):
            raise ConfigError(f"repositories[{index}] 必须是对象")
        repo_id = str(item.get("id") or "").strip()
        if not repo_id:
            raise ConfigError(f"repositories[{index}].id 不能为空")
        if repo_id in seen_ids:
            raise ConfigError(f"仓库 id 重复: {repo_id}")
        seen_ids.add(repo_id)
        mount = _clean_mount(item.get("mount"))
        if mount in seen_mounts:
            raise ConfigError(f"repository.mount 重复: {mount}")
        seen_mounts.add(mount)
        source_mode = str(item.get("sourceMode", item.get("source_mode", "svn")) or "svn").strip().lower()
        if source_mode not in ("local", "svn", "symlink"):
            raise ConfigError(f"repositories[{index}].sourceMode 必须是 local、svn 或 symlink")
        raw_url = str(item.get("url") or "").strip()
        link_target = ""
        if source_mode == "svn":
            if not raw_url:
                raise ConfigError(
                    f"repositories[{index}].url 不能为空：sourceMode=svn 的仓库必须填写 SVN 地址"
                    f"（本地/软链接仓库请改用 sourceMode=local/symlink，并在「仓库配置」页维护）")
            repo_url = _check_url(raw_url, f"repositories[{index}].url")
        else:
            if raw_url:
                raise ConfigError(f"repositories[{index}] 非 SVN 模式不能配置 SVN URL，请清空 url")
            repo_url = ""
        if source_mode == "symlink":
            link_target = _resolve_link_target(
                base, item.get("linkTarget", item.get("link_target", "")), docs_dir)
        sync_interval = item.get("syncIntervalSeconds", None)
        if sync_interval is not None:
            if isinstance(sync_interval, bool):
                raise ConfigError(f"repositories[{index}].syncIntervalSeconds 必须是数值（秒，0 表示不自动同步）")
            try:
                sync_interval = float(sync_interval)
            except (TypeError, ValueError):
                raise ConfigError(f"repositories[{index}].syncIntervalSeconds 必须是数值（秒，0 表示不自动同步）")
            if isinstance(sync_interval, bool) or not math.isfinite(sync_interval) or sync_interval < 0:
                raise ConfigError(f"repositories[{index}].syncIntervalSeconds 必须是有限的非负数")
        if source_mode == "symlink":
            sync_interval = None
            allow_commit = bool(item.get("allowCommit", False))
            read_only = bool(item.get("readOnly", False)) or not allow_commit
        else:
            allow_commit = bool(item.get("allowCommit", True))
            read_only = bool(item.get("readOnly", False))
        repositories.append({
            "id": repo_id,
            "display_name": str(item.get('displayName') or '').strip()[:120],
            "entry_slug": str(item.get('entrySlug') or repo_id).strip(),
            "mount": mount,
            "source_mode": source_mode,
            "link_target": link_target,
            "url": repo_url,
            "credential_group": str(item.get("credential_group") or credential_group).strip() or credential_group,
            "group": str(item.get("group") or "").strip() or str(item.get("credential_group") or credential_group).strip() or "默认",
            "read_only": read_only,
            "allow_commit": allow_commit,
            "sync_interval": sync_interval,
        })

    # 配置页新建仓库后，入口页需要立即能打开空文件夹视图。
    # 目录固定建在 docs/md/<mount 去掉 md/ 前缀>；软链接必须由链接管理接口创建，不能先创建同名普通目录。
    if create_mounts:
        md_root = Path(docs_dir).resolve() / "md"
        for repo in repositories:
            if repo["source_mode"] == "symlink":
                continue
            mount_parts = [part for part in repo["mount"].split("/")[1:] if part]
            if mount_parts:
                try:
                    (md_root.joinpath(*mount_parts)).mkdir(parents=True, exist_ok=True)
                except OSError as error:
                    raise ConfigError("无法创建仓库目录 %s: %s" % (repo["mount"], error))

    ai_raw = raw.get("ai") or {}
    if not isinstance(ai_raw, dict):
        raise ConfigError('ai 必须为 JSON 对象')
    # 旧 ai.provider/baseUrl/model/apiKey 等字段不再读取，保存时也不会写回。
    from . import code_qa
    try:
        ai = {'claude': code_qa.validate(ai_raw.get('claude'))}
    except ValueError as error:
        raise ConfigError(str(error))

    from . import policy
    try:
        authorization = policy.normalize(raw)
        cache = policy.options(raw.get('cache') or {}, policy.CACHE_DEFAULTS)
        compare = policy.options(raw.get('historyCompare') or {}, policy.COMPARE_DEFAULTS)
        uploads = policy.upload_options(raw.get('uploads') or {})
        auth_options = policy.options(auth_raw, policy.AUTH_DEFAULTS)
    except (ValueError, TypeError, AttributeError) as error:
        raise ConfigError(str(error))
    gt_feedback = _parse_gt_feedback(raw.get("gtFeedback") or {})
    result = {
        "authorization": authorization, "cache": cache, "historyCompare": compare, "uploads": uploads,
        "gt_feedback": gt_feedback,
        "pathAliases": raw.get('pathAliases') or {}, "entryAliases": raw.get('entryAliases') or {},
        "path": config_path.resolve(),
        "profile_name": raw.get("profileName", "md2web_config.json"),
        "credentials": credentials,
        "security": {"secretKey": secret_key, "generated": secret_generated},
        "server": {"bind": bind, "port": port, "secure_cookies": secure_cookies},
        "auth": {
            "url": auth_url,
            "credential_group": credential_group,
            "session_hours": float(session_hours),
            "idle_minutes": float(idle_minutes),
        },
        "storage": {
            "database": database,
            "workspaces": workspaces,
            "database_raw": database_raw,
            "workspaces_raw": workspaces_raw,
        },
        "sync": {
            "interval_seconds": float(interval),
            "credential_source": str(sync_raw.get("credential_source") or "").strip(),
            "credential_name": str(sync_raw.get("credential_name") or "").strip(),
        },
        "repositories": repositories,
        "folder_groups": folder_groups,
        "site_backup": site_backup,
        "ai": ai,
    }
    result['auth'].update(auth_options)
    return result


def ensure_secret_key(config, docs_dir):
    """把新生成的 security.secretKey 写回配置文件（失败时仅警告，密钥仍在内存中）。"""
    if not config.get("security", {}).get("generated"):
        return config
    try:
        saved = save_config(config["path"], config_to_json(config), docs_dir, create_mounts=False)
        saved["security"]["generated"] = False
        return saved
    except Exception as error:  # 配置只读等情况：本次运行仍可用，重启会重新生成
        print("[警告] 无法写入 security.secretKey（%s）；SVN 口令将在重启后需要重新登录" % error)
        config["security"]["generated"] = False
        return config


def config_to_json(config):
    """把已加载配置还原成文件结构（含 security，供写回磁盘；API 层返回前需剥离）。"""
    data = {
        "profileName": config.get("profile_name", "md2web_config.json"),
        "credentials": config.get("credentials"),
        "server": dict(config["server"]),
        "auth": {
            "url": config["auth"]["url"],
            "credential_group": config["auth"]["credential_group"],
            "session_hours": config["auth"]["session_hours"],
            "idle_minutes": config["auth"]["idle_minutes"],
        },
        "storage": {
            "database": config["storage"].get("database_raw", "../data/md2web.sqlite3"),
            "workspaces": config["storage"].get("workspaces_raw", "../data/workspaces"),
        },
        "sync": dict(config["sync"]),
        "folderGroups": dict(config.get("folder_groups") or {}),
        "siteBackup": {
            "enabled": bool(config.get("site_backup", {}).get("enabled")),
            "url": config.get("site_backup", {}).get("url", ""),
            "intervalSeconds": config.get("site_backup", {}).get("interval_seconds", 3600),
            "include": list(config.get("site_backup", {}).get("include", ["docs"])),
            "message": config.get("site_backup", {}).get("message", "site backup"),
        },
        "repositories": [
            {"id": repo["id"], "mount": repo["mount"], "sourceMode": repo.get("source_mode", "svn"),
             "displayName": repo.get('display_name', ''), "entrySlug": repo.get('entry_slug', repo['id']),
             "linkTarget": repo.get("link_target", ""),
             "url": repo["url"],
             "credential_group": repo["credential_group"], "group": repo.get("group") or "默认",
             "readOnly": bool(repo.get("read_only")), "allowCommit": bool(repo.get("allow_commit", True)),
             "syncIntervalSeconds": repo.get("sync_interval")}
            for repo in config["repositories"]
        ],
        "ai": dict(config["ai"]),
        "gtFeedback": _gt_feedback_to_json(config.get("gt_feedback")),
    }
    if config.get("security", {}).get("secretKey"):
        data["security"] = {"secretKey": config["security"]["secretKey"]}
    from . import policy
    data['configSchemaVersion'] = 2
    for key in ('authorization', 'cache', 'historyCompare', 'uploads', 'pathAliases', 'entryAliases'):
        data[key] = config.get(key, {})
    for key, value in policy.AUTH_DEFAULTS.items():
        data['auth'][key] = config['auth'].get(key, value)
    return data


def _inherit_repository_fields(payload, old):
    """按仓库 id 继承客户端未提交的来源类型/权限等字段。

    网页「服务设置」弹窗整体回传配置时只带自己编辑的字段；这里用磁盘上的既有
    配置补齐缺失项，避免把本地/软链接仓库误当成 SVN 仓库（url 为空直接校验失败），
    也避免只读仓库的权限被静默改写。客户端显式给出的字段一律以客户端为准。
    """
    if not isinstance(payload, dict) or not isinstance(old, dict):
        return
    repositories = payload.get("repositories")
    if not isinstance(repositories, list):
        return
    previous = {}
    for item in old.get("repositories") or []:
        if isinstance(item, dict) and item.get("id"):
            previous[str(item["id"]).strip()] = item
    if not previous:
        return
    for item in repositories:
        if not isinstance(item, dict):
            continue
        old_item = previous.get(str(item.get("id") or "").strip())
        if not old_item:
            continue
        for aliases in REPOSITORY_INHERITED_FIELDS:
            if any(alias in item for alias in aliases):
                continue
            for alias in aliases:
                if alias in old_item:
                    item[alias] = old_item[alias]
                    break


def save_config(path, payload, docs_dir, create_mounts=True, sync_profiles=True):
    """校验并原子写入配置文件，返回加载后的配置。

    载荷里没有 security.secretKey 时保留磁盘上的原值（网页端不应接触该密钥）。
    载荷里缺少仓库的来源类型/权限字段时沿用磁盘上的既有值（见 _inherit_repository_fields）。
    """
    if not isinstance(payload, dict):
        raise ConfigError("配置必须是 JSON 对象")
    payload = json.loads(json.dumps(payload))
    if 'ai' in payload:
        if not isinstance(payload['ai'], dict):
            raise ConfigError('ai 必须为 JSON 对象')
        # 旧 API/Key/模型字段不再落盘，只保留 claude。
        claude = payload['ai'].get('claude')
        payload['ai'] = {} if claude is None else {'claude': claude}
    from . import config_profiles
    if Path(path).is_file():
        old = json.loads(Path(path).read_text(encoding='utf-8'))
        if isinstance(old, dict):
            payload.setdefault('profileName', old.get('profileName', config_profiles.DEFAULT_NAME))
            payload.setdefault('credentials', old.get('credentials'))
            if 'gtFeedback' not in payload and isinstance(old.get('gtFeedback'), dict):
                payload['gtFeedback'] = old['gtFeedback']
            _inherit_repository_fields(payload, old)
    payload['profileName'] = config_profiles.validate_name(payload.get('profileName', config_profiles.DEFAULT_NAME))
    secret = str(((payload.get("security") or {}).get("secretKey")) or "").strip()
    if not secret:
        existing = ""
        existing_path = Path(path)
        if existing_path.is_file():
            try:
                raw_existing = json.loads(existing_path.read_text(encoding="utf-8"))
                existing = str(((raw_existing.get("security") or {}).get("secretKey")) or "").strip()
            except (json.JSONDecodeError, OSError):
                existing = ""
        payload["security"] = {"secretKey": existing or generate_key()}
    config_path = Path(path)
    config_path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    handle = tempfile.NamedTemporaryFile(
        mode="w", encoding="utf-8", newline="\n", delete=False,
        dir=str(config_path.parent), prefix="." + config_path.name + ".", suffix=".tmp",
    )
    tmp_path = Path(handle.name)
    try:
        with handle:
            handle.write(text)
        loaded = load_config(tmp_path, docs_dir, allow_incomplete=True, create_mounts=create_mounts)
        loaded["path"] = config_path.resolve()
        if sync_profiles:
            config_profiles.persist(loaded, docs_dir, runtime_payload=payload)
        else:
            config_profiles.atomic_json(config_path, payload)
        tmp_path.unlink()
    except Exception:
        if tmp_path.exists():
            try:
                tmp_path.unlink()
            except OSError:
                pass
        raise
    loaded["path"] = config_path.resolve()
    return loaded


def reconcile_deleted_folders(config, docs_dir):
    """清理手动删除的目录映射；保留尚未拉取的 SVN 库和暂不可用的链接。"""
    from . import folder_sources
    docs = Path(docs_dir)
    md = docs / 'md'
    if not md.is_dir():
        return {'changed': False, 'repositories': [], 'folderGroups': []}
    list(md.iterdir())  # 根目录访问失败时不能误判为人为删除。
    known = set()
    for path, key in ((docs / 'lib' / 'source-folders.json', 'folders'),
                      (docs / 'html' / 'search-index.json', None),
                      (docs.parent / 'data' / 'source-folders-before-update.json', 'folders'),
                      (docs.parent / 'data' / 'search-index-before-update.json', None)):
        try:
            data = json.loads(path.read_text(encoding='utf-8'))
            if key:
                known.update(item for item in data.get(key, []) if isinstance(item, str))
            else:
                known.update(route.lstrip('/') for route in data if route.startswith('/md/'))
        except (OSError, ValueError, AttributeError):
            pass
    def missing(mount):
        target = docs.joinpath(*mount.split('/'))
        try:
            target.lstat()
            return False
        except (FileNotFoundError, NotADirectoryError):
            return not folder_sources.has_link_ancestor(md, mount)
    removed = []
    for repo in config.get('repositories', []):
        mount = repo['mount']
        existed = any(path == mount or path.startswith(mount + '/') for path in known)
        if missing(mount) and (repo.get('source_mode') == 'local' or existed):
            removed.append(mount)
    groups = [mount for mount in config.get('folder_groups', {}) if missing(mount)]
    if not removed and not groups:
        return {'changed': False, 'repositories': [], 'folderGroups': []}
    payload = config_to_json(config)
    payload['repositories'] = [repo for repo in payload['repositories'] if repo['mount'] not in removed]
    payload['folderGroups'] = {mount: group for mount, group in payload['folderGroups'].items() if mount not in groups}
    loaded = save_config(config['path'], payload, docs_dir, create_mounts=False)
    config.clear()
    config.update(loaded)
    return {'changed': True, 'repositories': removed, 'folderGroups': groups}


def default_config():
    """首次启动时写入的默认配置（SVN 地址留空，待管理员在网页设置中填写）。"""
    return {
        "security": {"secretKey": generate_key()},
        "server": {"bind": "0.0.0.0", "port": 8882, "secure_cookies": False},
        "auth": {
            "url": "",
            "credential_group": "default",
            "session_hours": DEFAULT_SESSION_HOURS,
            "idle_minutes": DEFAULT_IDLE_MINUTES,
        },
        "storage": {"database": "../data/md2web.sqlite3", "workspaces": "../data/workspaces"},
        "sync": {"interval_seconds": DEFAULT_SYNC_INTERVAL, "credential_source": "", "credential_name": ""},
        "folderGroups": {},
        "siteBackup": {"enabled": False, "url": "", "intervalSeconds": 3600, "include": ["docs"],
                       "message": "site backup"},
        "repositories": [],
        "ai": default_ai(),
        "gtFeedback": _gt_feedback_to_json({}),
    }


def default_ai():
    """默认只启用 Claude 命令配置；旧 API/Key/模型字段不存在。"""
    from . import code_qa
    return {"claude": code_qa.validate(None)}


def match_repository(config, document_path):
    """按目录段最长前缀匹配仓库；'md/A' 不匹配 'md/AB'。"""
    rel = str(document_path or "").strip().replace("\\", "/").lstrip("/")
    best = None
    best_length = -1
    for repo in config.get("repositories") or []:
        mount = repo["mount"]
        if rel == mount or rel.startswith(mount + "/"):
            if len(mount) > best_length:
                best = repo
                best_length = len(mount)
    return best


def public_config(config):
    """给未登录前端的配置视图：不含认证地址、AI Key 与任何凭据。"""
    ai = config.get("ai") or {}
    return {
        "uploads": dict(config.get('uploads') or {'maxFileMB': 500}),
        "repositories": [
            {"id": repo["id"], "mount": repo["mount"], "sourceMode": repo.get("source_mode", "svn"),
             "linkTarget": repo.get("link_target", ""),
             "url": repo["url"],
             "group": repo.get("group") or "默认", "readOnly": bool(repo.get("read_only")),
             "allowCommit": bool(repo.get("allow_commit", True)),
             "syncIntervalSeconds": repo.get("sync_interval")}
            for repo in config.get("repositories") or []
        ],
        "sessionHours": config["auth"]["session_hours"],
        "idleMinutes": config["auth"]["idle_minutes"],
        "authConfigured": bool(config["auth"]["url"]),
        "ai": {"enabled": bool((ai.get('claude') or {}).get('enabled'))},
        "gtFeedback": {"enabled": bool((config.get("gt_feedback") or {}).get("enabled", True))},
    }


def authenticated_config(config):
    """给已登录用户的脱敏公共 AI 状态，不包含服务凭据。"""
    data = public_config(config)
    # Public sessions never receive provider credentials.
    return data
