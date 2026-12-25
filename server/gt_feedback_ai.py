"""gt_feedback/ai：QLAKE 工作台 AI 反馈与 AI 文档提交服务。

提供 Bearer 令牌鉴权、反馈创建（含幂等/限速）、AI 文档提交（按年月归档、
IP/Build By 构建信息注入、本地仓库发布与幂等）以及管理员令牌管理辅助。
本模块不直接注册 Flask 路由，由 server/app.py 在 create_app 内调用。
"""

import hashlib
import hmac
import ipaddress
import json
import re
import secrets
import sqlite3
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote, urlparse

from . import config as server_config
from . import database, documents, folder_sources, operations, policy


SCOPE_FEEDBACK = "feedback:write"
SCOPE_MD = "md:write"
VALID_SCOPES = (SCOPE_FEEDBACK, SCOPE_MD)
AI_UPLOAD_MAX_BYTES = 20 * 1024 * 1024
BANNER_MAX_BYTES = 1536

FEEDBACK_META_KEYS = (
    "assistant", "client", "model", "sessionId", "traceId", "pageUrl", "user", "tool",
)
BUILD_FIELD_LIMITS = (
    ("project", ("project",), 80),
    ("appRevision", ("appRevision", "app_revision", "appRev"), 80),
    ("sdkRevision", ("sdkRevision", "sdk_revision", "sdkRev"), 80),
    ("linuxVer", ("linuxVer", "linux_ver"), 120),
    ("buildBy", ("buildBy", "build_by"), 160),
    ("runBy", ("runBy", "run_by"), 160),
    ("regdbVersion", ("regdbVersion", "regdb_version"), 80),
)
WEEKDAYS = ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")
MONTHS = ("Jan", "Feb", "Mar", "Apr", "May", "Jun",
          "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
BANNER_RE = re.compile(
    r"<!--\s*gt-ai-doc-meta:begin\s*-->.*?<!--\s*gt-ai-doc-meta:end\s*-->",
    re.S,
)
MONTH_RE = re.compile(r"^([0-9]{4})-(0[1-9]|1[0-2])$")
RESERVED_WINDOWS_NAMES = set(
    ["CON", "PRN", "AUX", "NUL"] + ["COM%d" % i for i in range(1, 10)]
    + ["LPT%d" % i for i in range(1, 10)]
)

_RATE_LOCK = threading.Lock()
_RATE_BUCKETS = {}


class GtFeedbackError(Exception):
    def __init__(self, status, code, message, **extra):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra


def _error(status, code, message, **extra):
    raise GtFeedbackError(status, code, message, **extra)


def reset_rate_limits():
    with _RATE_LOCK:
        _RATE_BUCKETS.clear()


def _check_rate(token_id, kind, config, now_ts=None):
    cfg = (config.get("gt_feedback") or {}).get("ai_docs") or {}
    if kind == "feedback":
        limit = int(cfg.get("feedback_per_10_min", 10))
        window = 600.0
    else:
        limit = int(cfg.get("md_per_hour", 3))
        window = 3600.0
    if limit <= 0:
        return
    now = time.time() if now_ts is None else float(now_ts)
    key = (int(token_id), str(kind))
    with _RATE_LOCK:
        stamps = [item for item in _RATE_BUCKETS.get(key, []) if now - item < window]
        if len(stamps) >= limit:
            retry = max(1, int(window - (now - min(stamps))) + 1)
            _error(429, "rate_limited", "请求过于频繁，请稍后重试", retryAfter=retry)
        stamps.append(now)
        _RATE_BUCKETS[key] = stamps


def _stamp(now=None):
    dt = _utcnow(now)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _utcnow(now=None):
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None:
        return now.replace(tzinfo=timezone.utc)
    return now.astimezone(timezone.utc)


def _parse_iso(value):
    if not value:
        return None
    try:
        return datetime.strptime(str(value), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except ValueError:
        return None


def _sha256(text):
    return hashlib.sha256(str(text).encode("utf-8")).hexdigest()


def _token_digest(raw):
    return _sha256(raw)


def new_token_string():
    raw = "md2fb_" + secrets.token_urlsafe(32)
    return raw, raw[:12], _token_digest(raw)


def token_scopes(token):
    if isinstance(token.get("scopes"), (list, tuple)):
        return [str(item).strip() for item in token["scopes"] if str(item).strip()]
    return [item.strip() for item in str(token.get("scopes") or "").split(",") if item.strip()]


def _extract_bearer(header):
    text = str(header or "").strip()
    if not text:
        return ""
    if text[:7].lower() != "bearer ":
        return ""
    return text[7:].strip()


def authenticate_bearer(conn, authorization, required_scope=None, now=None):
    raw = _extract_bearer(authorization)
    if not raw:
        _error(401, "unauthorized", "缺少或无效的 Authorization Bearer 令牌")
    digest = _token_digest(raw)
    token = database.get_feedback_ai_token_by_hash(conn, digest)
    if token is None or not hmac.compare_digest(str(token.get("token_hash") or ""), digest):
        _error(401, "unauthorized", "AI 反馈令牌无效")
    if token.get("revoked_at"):
        _error(403, "forbidden", "AI 反馈令牌已撤销")
    if not token.get("enabled"):
        _error(403, "forbidden", "AI 反馈令牌已停用")
    now_dt = _utcnow(now)
    expires = _parse_iso(token.get("expires_at"))
    if expires is not None and now_dt >= expires:
        _error(401, "unauthorized", "AI 反馈令牌已过期")
    owner = database.get_user_by_id(conn, token.get("owner_user_id"))
    if owner is None or owner.get("disabled"):
        _error(403, "forbidden", "AI 反馈令牌所属用户不存在或已停用")
    scopes = token_scopes(token)
    if required_scope and required_scope not in scopes:
        _error(403, "forbidden", "AI 反馈令牌缺少所需 scope：%s" % required_scope)
    database.touch_feedback_ai_token(conn, token["id"], now=_stamp(now_dt))
    token["_scopes"] = scopes
    return token


def create_admin_token(conn, payload, admin_id, now=None):
    if not isinstance(payload, dict):
        _error(400, "invalid_request", "请求体必须是 JSON 对象")
    name = _single_line(payload.get("name") or "AI feedback token", 80) or "AI feedback token"
    owner_raw = payload.get("ownerUserId")
    if owner_raw is None or owner_raw == "" or isinstance(owner_raw, bool):
        _error(400, "invalid_request", "ownerUserId 必填")
    try:
        owner_id = int(owner_raw)
    except (TypeError, ValueError):
        _error(400, "invalid_request", "ownerUserId 必须是整数")
    owner = database.get_user_by_id(conn, owner_id)
    if owner is None:
        _error(400, "invalid_request", "ownerUserId 对应的用户不存在")
    if owner.get("disabled"):
        _error(400, "invalid_request", "ownerUserId 对应的用户已停用")
    author_name = _single_line(
        payload.get("authorName") or owner.get("display_name") or owner.get("svn_username") or "AI 助手", 80
    ) or "AI 助手"
    scopes_raw = payload.get("scopes")
    if scopes_raw is None:
        scopes = [SCOPE_FEEDBACK]
    elif isinstance(scopes_raw, str):
        scopes = [item.strip() for item in scopes_raw.split(",") if item.strip()]
    elif isinstance(scopes_raw, (list, tuple)):
        scopes = [str(item).strip() for item in scopes_raw if str(item).strip()]
    else:
        _error(400, "invalid_request", "scopes 必须是数组或逗号分隔字符串")
    deduped = []
    for item in scopes:
        if item not in VALID_SCOPES:
            _error(400, "invalid_request", "不支持的 scope：%s" % item)
        if item not in deduped:
            deduped.append(item)
    if not deduped:
        _error(400, "invalid_request", "scopes 不能为空")
    now_dt = _utcnow(now)
    expires_at = None
    if payload.get("expiresDays") is not None:
        days = payload.get("expiresDays")
        if isinstance(days, bool) or not isinstance(days, (int, float)) or days <= 0 or days > 3650:
            _error(400, "invalid_request", "expiresDays 必须是 1~3650 天的正数")
        expires_at = _stamp(now_dt + timedelta(days=float(days)))
    raw, prefix, digest = new_token_string()
    token_id = database.create_feedback_ai_token(
        conn, name, digest, prefix, owner_id, author_name, deduped,
        expires_at=expires_at, created_by=admin_id, now=_stamp(now_dt),
    )
    return {
        "ok": True,
        "id": token_id,
        "name": name,
        "prefix": prefix,
        "token": raw,
        "scopes": deduped,
        "expiresAt": expires_at,
    }


def list_admin_tokens(conn):
    result = []
    for row in database.list_feedback_ai_tokens(conn):
        owner = database.get_user_by_id(conn, row.get("owner_user_id"))
        result.append({
            "id": row.get("id"),
            "name": row.get("name"),
            "prefix": row.get("token_prefix"),
            "ownerUserId": row.get("owner_user_id"),
            "ownerUsername": (owner or {}).get("svn_username") or "",
            "authorName": row.get("author_name"),
            "scopes": token_scopes(row),
            "enabled": bool(row.get("enabled")),
            "createdAt": row.get("created_at"),
            "expiresAt": row.get("expires_at"),
            "lastUsedAt": row.get("last_used_at"),
            "revokedAt": row.get("revoked_at"),
            "createdBy": row.get("created_by"),
        })
    return {"ok": True, "tokens": result}


def revoke_admin_token(conn, payload, now=None):
    if not isinstance(payload, dict):
        _error(400, "invalid_request", "请求体必须是 JSON 对象")
    raw_id = payload.get("id")
    try:
        token_id = int(raw_id)
    except (TypeError, ValueError):
        _error(400, "invalid_request", "缺少有效的令牌 id")
    token = database.get_feedback_ai_token(conn, token_id)
    if token is None:
        _error(404, "not_found", "令牌不存在")
    revoked = database.revoke_feedback_ai_token(conn, token_id, now=_stamp(now))
    return {"ok": True, "id": token_id, "revoked": bool(revoked), "_name": token.get("name") or ""}


def _single_line(value, max_len=200):
    text = str(value if value is not None else "")
    text = text.replace("\r", " ").replace("\n", " ").replace("\t", " ")
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", text)
    text = re.sub(r"\s+", " ", text).strip()
    if max_len and len(text) > max_len:
        text = text[:max_len]
    return text


def _md_value(value, max_len=200):
    text = _single_line(value, max_len)
    text = text.replace("\\", "\\\\").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    for ch in ("`", "*", "_", "[", "]"):
        text = text.replace(ch, "\\" + ch)
    return text


def _clean_proxies(values):
    result = []
    for item in values or []:
        try:
            result.append(ipaddress.ip_network(str(item), strict=False))
        except ValueError:
            continue
    return result


def _normalize_ip(value):
    text = str(value or "").strip()
    if not text:
        return ""
    try:
        addr = ipaddress.ip_address(text)
    except ValueError:
        return ""
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return str(addr)


def _public_base_url(config, request):
    base = str((config.get("gt_feedback") or {}).get("public_base_url") or "").strip().rstrip("/")
    if base:
        return base
    if request is not None and getattr(request, "host_url", None):
        return request.host_url.rstrip("/")
    return ""


def _tz_label(offset):
    if offset == 480:
        return "CST"
    if offset == 0:
        return "UTC"
    sign = "+" if offset >= 0 else "-"
    value = abs(int(offset))
    return "UTC%s%02d:%02d" % (sign, value // 60, value % 60)


def _display_time(dt, offset_minutes):
    local = dt + timedelta(minutes=int(offset_minutes))
    return "%s %s %02d %02d:%02d:%02d %s %d" % (
        WEEKDAYS[local.weekday()], MONTHS[local.month - 1], local.day,
        local.hour, local.minute, local.second, _tz_label(offset_minutes), local.year,
    )


def _month_folder(dt, offset_minutes):
    local = dt + timedelta(minutes=int(offset_minutes))
    return local.strftime("%Y-%m")


def request_context(config, request, now=None):
    now_dt = _utcnow(now)
    cfg = config.get("gt_feedback") or {}
    docs = cfg.get("ai_docs") or {}
    remote_raw = ""
    if request is not None:
        remote_raw = request.remote_addr or request.environ.get("REMOTE_ADDR") or ""
    source_ip = _normalize_ip(remote_raw) or (str(remote_raw).strip() or "unknown")
    client_ip = source_ip
    forwarded_for = ""
    if docs.get("record_forwarded_for") and source_ip != "unknown":
        try:
            addr = ipaddress.ip_address(source_ip)
            trusted = any(addr in net for net in _clean_proxies(docs.get("trusted_proxies")))
        except ValueError:
            trusted = False
        if trusted and request is not None:
            chain = []
            for item in str(request.headers.get("X-Forwarded-For") or "").split(","):
                ip = _normalize_ip(item)
                if ip:
                    chain.append(ip)
            if chain:
                client_ip = chain[0]
                forwarded_for = ", ".join(chain)
    base_url = _public_base_url(config, request)
    parsed = urlparse(base_url)
    server_addr = parsed.netloc or (getattr(request, "host", "") if request is not None else "")
    offset = int(docs.get("timezone_offset_minutes", 480))
    return {
        "now": now_dt,
        "stamp": _stamp(now_dt),
        "display": _display_time(now_dt, offset),
        "offset": offset,
        "sourceIp": source_ip,
        "clientIp": client_ip,
        "forwardedFor": forwarded_for,
        "serverAddr": server_addr,
        "baseUrl": base_url,
    }


def _sanitize_meta(raw, allowed, label="meta"):
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        _error(400, "invalid_request", "%s 必须是 JSON 对象" % label)
    result = {}
    for key in allowed:
        if key not in raw or raw[key] is None:
            continue
        value = raw[key]
        if isinstance(value, (dict, list, tuple)):
            _error(400, "invalid_request", "%s.%s 必须是字符串或数字" % (label, key))
        text = _single_line(value, 200)
        if text:
            result[key] = text
    if len(json.dumps(result, ensure_ascii=False).encode("utf-8")) > 4096:
        _error(400, "invalid_request", "%s 过大（上限 4 KB）" % label)
    return result


def parse_feedback_fields(payload):
    """与网页 /__feedback 共用：标题/正文校验与长度规范一致。"""
    if not isinstance(payload, dict):
        _error(400, "invalid_request", "请求体必须是 JSON 对象")
    title = str(payload.get("title") or "").strip()
    body = str(payload.get("body") or "").strip()
    page = str(payload.get("page") or "").strip()[:300]
    if len(title) < 2 or not body:
        _error(400, "invalid_request", "请填写标题（至少 2 个字）与问题描述")
    return title[:200], body[:8000], page


def clean_feedback_assets(docs_root, values, key, limit=12):
    """与网页 /__feedback 共用：只保留已存在的反馈资产路径。"""
    if not isinstance(values, list):
        return []
    prefix = "html/images" if key == "images" else "html/uploads"
    result = []
    for raw in values[:limit]:
        value = str(raw or "").strip().replace("\\", "/")
        if not value.startswith(prefix + "/"):
            continue
        name = value[len(prefix) + 1:]
        if not name or "/" in name or ".." in name or name.startswith("."):
            continue
        if not (Path(docs_root) / prefix / name).is_file():
            continue
        if value not in result:
            result.append(value)
    return result


def _request_hash(payload):
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return _sha256(raw)


def _feedback_response(feedback_id, created_at, config, request, deduplicated=False):
    base = _public_base_url(config, request)
    return {
        "ok": True,
        "id": feedback_id,
        "status": "open",
        "source": "ai",
        "deduplicated": bool(deduplicated),
        "createdAt": created_at,
        "url": "%s/html/md2web_feedback.html#feedback-%s" % (base, feedback_id),
    }


def submit_feedback(conn, config, docs_root, token, request, now=None):
    payload = request.get_json(silent=True)
    title, body, page = parse_feedback_fields(payload)
    images = clean_feedback_assets(docs_root, payload.get("images"), "images")
    attachments = clean_feedback_assets(docs_root, payload.get("attachments"), "attachments")
    meta = _sanitize_meta(payload.get("meta"), FEEDBACK_META_KEYS)
    raw_key = request.headers.get("Idempotency-Key") or payload.get("idempotencyKey") or ""
    key = str(raw_key).strip()
    if len(key) > 128:
        _error(400, "invalid_request", "Idempotency-Key 不能超过 128 个字符")
    key = key or None
    req_hash = _request_hash({
        "title": title, "body": body, "page": page,
        "images": images, "attachments": attachments, "meta": meta,
    })
    if key:
        existing = database.get_feedback_by_idempotency(conn, token["id"], key)
        if existing is not None:
            if existing.get("request_hash") and existing.get("request_hash") != req_hash:
                _error(409, "idempotency_conflict", "相同 Idempotency-Key 的反馈内容不一致")
            return _feedback_response(existing["id"], existing.get("created_at") or _stamp(now),
                                      config, request, deduplicated=True)
    _check_rate(token["id"], "feedback", config)
    timestamp = _stamp(now)
    try:
        feedback_id = database.create_feedback(
            conn, token.get("owner_user_id"), token.get("author_name") or "AI 助手",
            title, body, page, images, attachments, now=timestamp,
            source="ai", ai_token_id=token["id"], idempotency_key=key,
            request_hash=req_hash, source_meta=meta,
        )
    except sqlite3.IntegrityError:
        if key:
            existing = database.get_feedback_by_idempotency(conn, token["id"], key)
            if existing is not None:
                if existing.get("request_hash") == req_hash:
                    return _feedback_response(existing["id"], existing.get("created_at") or timestamp,
                                              config, request, deduplicated=True)
                _error(409, "idempotency_conflict", "相同 Idempotency-Key 的反馈内容不一致")
        raise
    ctx = request_context(config, request, now)
    with conn:
        database.audit(conn, "feedback_create", "ok",
                       actor_id=token.get("owner_user_id"), resource=str(feedback_id),
                       client_ip=ctx.get("sourceIp"))
    return _feedback_response(feedback_id, timestamp, config, request, deduplicated=False)


def save_feedback_upload(config, docs_root, payload, kind, cap_bytes=None):
    """与网页 /__feedback/image|attachment 共用：保存反馈截图/附件。"""
    if not isinstance(payload, dict):
        _error(400, "invalid_request", "请求体必须是 JSON 对象")
    limit = policy.upload_bytes(config)
    if cap_bytes:
        limit = min(limit, int(cap_bytes))
    try:
        if kind == "image":
            result = documents.save_feedback_image(
                docs_root, payload.get("type"), payload.get("data"), max_bytes=limit
            )
        else:
            result = documents.save_feedback_attachment(
                docs_root, payload.get("name"), payload.get("data"), max_bytes=limit
            )
    except documents.MdSaveError as error:
        _error(error.status, "image_error" if kind == "image" else "attachment_error", error.message)
    return dict({"ok": True}, **result)


def _gt_feedback_cfg(config):
    cfg = config.get("gt_feedback")
    if not isinstance(cfg, dict):
        try:
            cfg = server_config._parse_gt_feedback({})
        except server_config.ConfigError as error:
            _error(503, "doc_target_unavailable", str(error))
    return cfg


def _folder_page_name(parts):
    return server_config._repo_page_name("_".join([str(item) for item in parts if str(item)]))


def doc_target_urls(config, request, info, month_folder, rel_path):
    base = info["base_url"]
    entry_url = "%s/html/%s" % (base, info["entry_page"])
    mount_parts = [part for part in info["mount"].split("/") if part]
    folder_parts = mount_parts[1:] if mount_parts and mount_parts[0] == "md" else mount_parts
    if len(folder_parts) > 0:
        folder_page = _folder_page_name(folder_parts)
    else:
        folder_page = info["entry_page"]
    folder_url = "%s/html/%s" % (base, folder_page)
    month_url = ""
    if month_folder:
        month_page = _folder_page_name(folder_parts + [month_folder])
        month_url = "%s/html/%s" % (base, month_page)
    page_url = "%s/html/%s#/%s" % (
        base, info["entry_page"], quote(rel_path, safe="/.-_~"),
    )
    return entry_url, folder_url, month_url, page_url


def _validate_doc_target(config, docs_root):
    cfg = _gt_feedback_cfg(config)
    if not cfg.get("enabled"):
        _error(503, "doc_target_unavailable", "AI 文档接口未启用")
    docs_cfg = cfg.get("ai_docs") or {}
    if not docs_cfg.get("enabled"):
        _error(503, "doc_target_unavailable", "AI 文档目录未启用")
    try:
        mount = server_config._clean_mount(docs_cfg.get("mount") or "md/GT_知识库/AI文档")
    except server_config.ConfigError as error:
        _error(503, "doc_target_unavailable", str(error))
    if mount == "md" or not mount.startswith("md/"):
        _error(503, "doc_target_unavailable", "AI 文档目录必须是 md/ 下的子目录")
    repo_id = docs_cfg.get("repository_id") or "GT_知识库"
    try:
        entry_page = server_config._normalize_entry_page(docs_cfg.get("entry_page"), repo_id)
    except server_config.ConfigError as error:
        _error(503, "doc_target_unavailable", str(error))
    max_bytes = docs_cfg.get("max_bytes", 2 * 1024 * 1024)
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or not 1024 <= max_bytes <= documents.MD_MAX_BODY:
        _error(503, "doc_target_unavailable", "AI 文档大小上限配置非法")
    repo = None
    for item in config.get("repositories") or []:
        if item.get("id") == repo_id:
            repo = item
            break
    if repo is not None:
        repo_mount = repo.get("mount") or ("md/" + repo_id)
        if not (mount == repo_mount or mount.startswith(repo_mount + "/")):
            _error(503, "doc_target_unavailable", "AI 文档目录不在 %s 仓库挂载路径下" % repo_id)
    else:
        if not (mount == "md/" + repo_id or mount.startswith("md/" + repo_id + "/")):
            _error(503, "doc_target_unavailable", "AI 文档目录未归属到 %s" % repo_id)
        if not (Path(docs_root) / "md" / repo_id).is_dir():
            _error(503, "doc_target_unavailable", "知识库仓库 %s 未配置或目录不存在" % repo_id)
    md_root = Path(docs_root) / "md"
    probe = mount + "/__probe__.md"
    binding = server_config.match_repository(config, probe)
    if binding is None:
        _error(503, "doc_target_unavailable", "AI 文档目录未关联本地仓库（请将目标配置为 sourceMode=local）")
    if (binding.get("source_mode") or "svn") != "local":
        _error(403, "doc_target_not_writable", "AI 文档目标仓库必须为 sourceMode=local")
    if binding.get("read_only") or binding.get("allow_commit") is False:
        _error(403, "doc_target_not_writable", "AI 文档目标仓库已设置为只读或禁止提交")
    if folder_sources.has_link_ancestor(md_root, probe):
        _error(403, "doc_target_not_writable", "AI 文档目录经过软链接，禁止直接写入")
    return {
        "cfg": cfg,
        "docs": docs_cfg,
        "mount": mount,
        "repository_id": repo_id,
        "entry_page": entry_page,
        "binding": binding,
        "md_root": md_root,
    }


def _validate_segment(segment, label="文件名"):
    if not segment or segment in (".", "..") or segment.startswith("."):
        _error(400, "invalid_filename", "%s非法：%s" % (label, segment))
    if len(segment) > 120:
        _error(400, "invalid_filename", "%s单段不能超过 120 个字符" % label)
    if any(ch in segment for ch in '\\:*?"<>|') or any(ord(ch) < 32 for ch in segment):
        _error(400, "invalid_filename", "%s包含非法字符：%s" % (label, segment))
    if segment.endswith(".") or segment.endswith(" ") or segment.startswith(" "):
        _error(400, "invalid_filename", "%s不能以空格或点结尾：%s" % (label, segment))
    base = segment.split(".", 1)[0].upper()
    if base in RESERVED_WINDOWS_NAMES:
        _error(400, "invalid_filename", "%s使用了系统保留名：%s" % (label, segment))


def sanitize_doc_filename(raw, allow_subfolders=False):
    raw_text = str(raw or "")
    if "\\" in raw_text:
        _error(400, "invalid_filename", "文件名不能包含反斜杠")
    text = raw_text.strip()
    if not text or text.startswith("/") or text.endswith("/"):
        _error(400, "invalid_filename", "文件名为空或含非法路径")
    if re.match(r"^[A-Za-z]:", text):
        _error(400, "invalid_filename", "文件名不能包含盘符")
    parts = text.split("/")
    if any(not part for part in parts):
        _error(400, "invalid_filename", "文件名包含空路径段")
    if not allow_subfolders and len(parts) != 1:
        _error(400, "invalid_filename", "当前配置不允许在月份目录下创建子目录")
    if len(parts) > 3:
        _error(400, "invalid_filename", "目录层级过深（最多两级子目录）")
    for part in parts:
        _validate_segment(part)
    leaf = parts[-1]
    suffix = Path(leaf).suffix
    if suffix == "":
        leaf = leaf + ".md"
        parts[-1] = leaf
        _validate_segment(leaf)
    elif suffix != ".md":
        _error(415, "unsupported_media_type", "仅支持 .md 文档")
    return "/".join(parts)


def _parse_existing_path(raw, config_docs):
    raw_text = str(raw or "")
    if "\\" in raw_text:
        _error(400, "invalid_path", "existingPath 不能包含反斜杠")
    text = raw_text.strip()
    if not text:
        _error(400, "invalid_path", "existingPath 不能为空")
    if (text.startswith("/") or re.match(r"^[A-Za-z]:", text)
            or text.startswith("md/") or text.endswith("/")):
        _error(400, "invalid_path", "existingPath 必须是 AI 文档目录下的相对路径")
    parts = text.split("/")
    if any(not part for part in parts) or any(part in (".", "..") or part.startswith(".") for part in parts):
        _error(400, "invalid_path", "existingPath 含非法路径段")
    month = ""
    if config_docs.get("partition_by_month", True):
        if len(parts) < 2 or not MONTH_RE.match(parts[0]):
            _error(400, "invalid_path", "existingPath 必须以 YYYY-MM/ 月份目录开头")
        month = parts[0]
        rest = parts[1:]
    else:
        rest = parts
    if not config_docs.get("allow_subfolders", False) and len(rest) != 1:
        _error(400, "invalid_path", "当前配置不允许子目录")
    if len(rest) > 3:
        _error(400, "invalid_path", "目录层级过深")
    for part in rest:
        _validate_segment(part, "路径")
    leaf = rest[-1]
    if Path(leaf).suffix != ".md":
        _error(400, "invalid_path", "existingPath 必须指向 .md 文件")
    return month, "/".join(rest)


def _clean_body(content):
    text = documents.normalize_eol(content)
    text = BANNER_RE.sub("", text)
    return text


def _inject_banner(body, banner, enabled=True):
    clean = _clean_body(body).strip("\n")
    if not enabled or not banner:
        return clean + "\n" if clean else ""
    front = ""
    rest = clean
    if rest.startswith("---\n"):
        match = re.match(r"^---\n.*?\n---\n?", rest, re.S)
        if match:
            front = match.group(0).rstrip("\n")
            rest = rest[match.end():].lstrip("\n")
    if rest.startswith("# "):
        nl = rest.find("\n")
        heading = rest if nl < 0 else rest[:nl]
        tail = "" if nl < 0 else rest[nl + 1:].lstrip("\n")
        out = heading + "\n\n" + banner + "\n"
        if tail:
            out += "\n" + tail + "\n"
    else:
        out = banner + "\n"
        if rest:
            out += "\n" + rest + "\n"
    if front:
        out = front + "\n\n" + out
    if not out.endswith("\n"):
        out += "\n"
    return out


def _parse_build(raw_build, raw_network, author_name, ctx):
    if raw_build is not None and not isinstance(raw_build, dict):
        _error(400, "invalid_build", "build 必须是 JSON 对象")
    if raw_network is not None and not isinstance(raw_network, dict):
        _error(400, "invalid_network", "network 必须是 JSON 对象")
    build_raw = raw_build or {}
    build_meta = {}
    for out_key, aliases, max_len in BUILD_FIELD_LIMITS:
        found = None
        for alias in aliases:
            if alias in build_raw and build_raw[alias] is not None:
                found = build_raw[alias]
                break
        if found is None:
            continue
        if isinstance(found, (dict, list, tuple)):
            _error(400, "invalid_build", "build.%s 必须是字符串" % out_key)
        text = _single_line(found, max_len + 1)
        if len(text) > max_len:
            _error(400, "invalid_build", "build.%s 过长（上限 %d 字符）" % (out_key, max_len))
        if text:
            build_meta[out_key] = text
    build = dict(build_meta)
    if not build.get("buildBy"):
        build["buildBy"] = _single_line("%s @ %s" % (author_name, ctx["display"]), 160)
    if not build.get("linuxVer"):
        build["linuxVer"] = "N/A"
    network_raw = raw_network or {}
    network = {}
    def take(keys):
        for key in keys:
            if key in network_raw and network_raw[key] is not None and str(network_raw[key]).strip() != "":
                return network_raw[key]
        return None
    wb_val = take(("workbenchIp", "workbench_ip", "clientLocalIp", "client_local_ip"))
    if wb_val is not None:
        ip = _normalize_ip(wb_val)
        if not ip:
            _error(400, "invalid_network", "network.workbenchIp 不是合法 IP")
        network["workbenchIp"] = ip
    dev_val = take(("deviceIp", "device_ip"))
    if dev_val is not None:
        ip = _normalize_ip(dev_val)
        if not ip:
            _error(400, "invalid_network", "network.deviceIp 不是合法 IP")
        network["deviceIp"] = ip
    dev_many = network_raw.get("deviceIps", network_raw.get("device_ips"))
    if dev_many is not None:
        if not isinstance(dev_many, list) or len(dev_many) > 8:
            _error(400, "invalid_network", "network.deviceIps 必须是数组且最多 8 项")
        ips = []
        for item in dev_many:
            ip = _normalize_ip(item)
            if not ip:
                _error(400, "invalid_network", "network.deviceIps 含非法 IP")
            if ip not in ips:
                ips.append(ip)
        network["deviceIps"] = ips
    host = take(("hostname", "hostName"))
    if host is not None:
        text = _single_line(host, 121)
        if len(text) > 120 or not re.match(r"^[A-Za-z0-9._-]+$", text):
            _error(400, "invalid_network", "network.hostname 格式非法")
        network["hostname"] = text
    return build_meta, build, network


def _fit_banner(required_lines, optional_lines, max_bytes=BANNER_MAX_BYTES):
    lines = list(required_lines)
    for line in optional_lines:
        candidate = lines[:-1] + [line, lines[-1]]
        if len("\n".join(candidate).encode("utf-8")) <= max_bytes:
            lines = candidate
    while len("\n".join(lines).encode("utf-8")) > max_bytes:
        index = max(range(1, max(2, len(lines) - 1)),
                    key=lambda i: len(lines[i].encode("utf-8")))
        line = lines[index]
        if len(line) <= 2:
            break
        line = line[:-1]
        if line.endswith("\\"):
            line = line[:-1]
        lines[index] = line
    return lines


def _build_metadata(config, request, token, docs_cfg, month_folder, meta, build, network, now=None):
    ctx = request_context(config, request, now)
    author_name = token.get("author_name") or "AI 助手"
    build_meta, build, network = _parse_build(build, network, author_name, ctx)
    metadata = {
        "submittedAt": ctx["stamp"],
        "submittedAtDisplay": ctx["display"],
        "monthFolder": month_folder or "",
        "sourceIp": ctx["sourceIp"],
        "clientIp": ctx["clientIp"],
        "serverAddr": ctx["serverAddr"],
        "authorName": author_name,
        "linuxVer": build.get("linuxVer") or "N/A",
        "buildBy": build.get("buildBy") or ("%s @ %s" % (author_name, ctx["display"])),
    }
    if ctx["forwardedFor"]:
        metadata["forwardedFor"] = ctx["forwardedFor"]
    for key in ("runBy", "project", "appRevision", "sdkRevision", "regdbVersion"):
        if build.get(key):
            metadata[key] = build[key]
    for key in ("workbenchIp", "deviceIp", "deviceIps", "hostname"):
        if key in network:
            metadata[key] = network[key]
    submit_user = author_name
    if meta.get("user"):
        submit_user = "%s（%s）" % (meta["user"], author_name)
    required = [
        "<!-- gt-ai-doc-meta:begin -->",
        "> **AI 文档构建信息**",
        ">",
        "> - 生成时间：%s" % _md_value(ctx["display"], 160),
        "> - 归档目录：%s" % _md_value(month_folder or "未分月", 80),
        "> - 来源 IP：%s" % _md_value(ctx["sourceIp"], 120),
        "> - 服务端地址：%s" % _md_value(ctx["serverAddr"], 160),
        "> - 提交用户：%s" % _md_value(submit_user, 220),
        "> - Linux VER：%s" % _md_value(build.get("linuxVer") or "N/A", 160),
        "> - Build By：%s" % _md_value(build.get("buildBy") or metadata["buildBy"], 220),
        "<!-- gt-ai-doc-meta:end -->",
    ]
    optional = []
    if ctx["forwardedFor"]:
        optional.append("> - 客户端 IP：%s" % _md_value(ctx["clientIp"], 120))
        optional.append("> - 代理链：%s" % _md_value(ctx["forwardedFor"], 240))
    if build.get("runBy"):
        optional.append("> - Run By：%s" % _md_value(build["runBy"], 220))
    version_parts = []
    if build.get("appRevision"):
        version_parts.append("APP r%s" % build["appRevision"])
    if build.get("sdkRevision"):
        version_parts.append("SDK r%s" % build["sdkRevision"])
    if build.get("regdbVersion"):
        version_parts.append("RegDB %s" % build["regdbVersion"])
    project_line = ""
    if build.get("project"):
        project_line = build["project"]
        if version_parts:
            project_line += "（%s）" % " / ".join(version_parts)
    elif version_parts:
        project_line = " / ".join(version_parts)
    if project_line:
        optional.append("> - Project：%s" % _md_value(project_line, 300))
    if network.get("workbenchIp"):
        optional.append("> - 工作台 IP：%s（调用方声明）" % _md_value(network["workbenchIp"], 80))
    if network.get("deviceIp") or network.get("deviceIps"):
        devs = []
        if network.get("deviceIp"):
            devs.append(network["deviceIp"])
        for item in network.get("deviceIps") or []:
            if item not in devs:
                devs.append(item)
        optional.append("> - 设备 IP：%s（调用方声明）" % _md_value(", ".join(devs), 260))
    if network.get("hostname"):
        optional.append("> - 主机名：%s（调用方声明）" % _md_value(network["hostname"], 160))
    if meta.get("traceId"):
        optional.append("> - Trace ID：%s" % _md_value(meta["traceId"], 200))
    if meta.get("sessionId"):
        optional.append("> - Session ID：%s" % _md_value(meta["sessionId"], 200))
    lines = _fit_banner(required, optional)
    return ctx, build_meta, network, metadata, "\n".join(lines)


def parse_markdown_request(request, max_bytes):
    if request.is_json:
        payload = request.get_json(silent=True)
        if not isinstance(payload, dict):
            _error(400, "invalid_request", "请求体必须是 JSON 对象")
        if "content" not in payload:
            _error(400, "invalid_request", "缺少 content")
        content = payload.get("content")
        if not isinstance(content, str):
            _error(400, "invalid_request", "content 必须是字符串")
        if len(content.encode("utf-8")) > max_bytes:
            _error(413, "content_too_large", "文档内容超过大小限制")
        return payload, content, None
    if request.mimetype == "multipart/form-data":
        uploads = request.files.getlist("file")
        if len(uploads) != 1:
            _error(415, "unsupported_media_type", "multipart 请求必须包含且仅包含一个 file 字段")
        upload = uploads[0]
        raw_name = str(upload.filename or "")
        if raw_name and not raw_name.endswith(".md"):
            _error(415, "unsupported_media_type", "上传文件必须是 .md 文档")
        data = upload.stream.read(max_bytes + 1)
        if len(data) > max_bytes:
            _error(413, "content_too_large", "文档内容超过大小限制")
        try:
            content = data.decode("utf-8")
        except UnicodeDecodeError:
            _error(400, "invalid_encoding", "文档内容不是合法 UTF-8")
        payload = {}
        for key in ("filename", "title", "mode", "baseHash", "existingPath", "month",
                    "summary", "idempotencyKey"):
            if key in request.form:
                payload[key] = request.form.get(key)
        for key in ("meta", "build", "network"):
            if key in request.form and str(request.form.get(key) or "").strip():
                try:
                    payload[key] = json.loads(request.form.get(key))
                except ValueError:
                    _error(400, "invalid_request", "%s 必须是合法 JSON 字符串" % key)
        if "tags" in request.form and str(request.form.get("tags") or "").strip():
            raw_tags = request.form.get("tags")
            try:
                payload["tags"] = json.loads(raw_tags)
            except ValueError:
                payload["tags"] = [item.strip() for item in raw_tags.split(",") if item.strip()]
        if raw_name and not payload.get("filename"):
            payload["filename"] = raw_name
        payload["content"] = content
        return payload, content, raw_name
    _error(415, "unsupported_media_type", "仅支持 application/json 或 multipart/form-data")


def _clean_tags(raw):
    if raw is None:
        return []
    if isinstance(raw, str):
        values = [item.strip() for item in raw.split(",") if item.strip()]
    elif isinstance(raw, (list, tuple)):
        values = [str(item).strip() for item in raw if str(item).strip()]
    else:
        _error(400, "invalid_request", "tags 必须是字符串数组")
    if len(values) > 10:
        _error(400, "invalid_request", "tags 最多 10 项")
    result = []
    for item in values:
        text = _single_line(item, 60)
        if text:
            result.append(text)
    return result


def _auto_doc_filename(title, ctx, offset):
    local = ctx["now"] + timedelta(minutes=int(offset))
    stamp = local.strftime("%Y%m%d-%H%M%S")
    raw = _single_line(title or "ai-doc", 120)
    slug = re.sub(r"[^0-9A-Za-z_\-\u3400-\u4dbf\u4e00-\u9fff]+", "-", raw, flags=re.UNICODE).strip("-")
    slug = slug[:40].strip("-") or "ai-doc"
    return "AI-%s-%s.md" % (stamp, slug)


def _doc_longer_replay(row):
    response = dict(row.get("response") or {})
    if not response:
        response = {
            "ok": True,
            "id": row.get("id"),
            "path": row.get("path"),
            "monthFolder": row.get("month_folder") or "",
            "title": row.get("title") or "",
            "mode": row.get("mode") or "create",
            "hash": row.get("content_hash") or "",
            "bodyHash": row.get("body_hash") or "",
            "metadata": row.get("metadata_snapshot") or {},
        }
    response["deduplicated"] = True
    return response


def submit_markdown(conn, config, docs_root, token, request, now=None):
    target = _validate_doc_target(config, docs_root)
    cfg = target["cfg"]
    docs_cfg = target["docs"]
    mount = target["mount"]
    allow_sub = bool(docs_cfg.get("allow_subfolders", False))
    partition = bool(docs_cfg.get("partition_by_month", True))
    metadata_banner = bool(docs_cfg.get("metadata_banner", True))
    offset = int(docs_cfg.get("timezone_offset_minutes", 480))
    max_bytes = int(docs_cfg.get("max_bytes", 2 * 1024 * 1024))
    payload, content, upload_name = parse_markdown_request(request, max_bytes)
    title = _single_line(payload.get("title") or "", 200)
    summary = _single_line(payload.get("summary") or "", 300)
    tags = _clean_tags(payload.get("tags"))
    meta = _sanitize_meta(payload.get("meta"), FEEDBACK_META_KEYS)
    mode = str(payload.get("mode") or "create").strip().lower() or "create"
    if mode not in ("create", "update"):
        _error(400, "invalid_request", "mode 只能是 create 或 update")
    body_clean = _clean_body(content)
    if not body_clean.strip():
        _error(400, "invalid_request", "content 不能为空")
    if not title:
        match = re.search(r"^#\s+(.+)$", body_clean, re.M)
        if match:
            title = _single_line(match.group(1), 200)
    base_hash = str(payload.get("baseHash") or "").strip()
    existing_path = payload.get("existingPath")
    month_raw = str(payload.get("month") or "").strip()
    raw_filename = payload.get("filename")
    if upload_name and not raw_filename:
        raw_filename = upload_name
    raw_key = request.headers.get("Idempotency-Key") or payload.get("idempotencyKey") or ""
    key = str(raw_key).strip()
    if len(key) > 128:
        _error(400, "invalid_request", "Idempotency-Key 不能超过 128 个字符")
    key = key or None
    body_hash = documents.text_hash(body_clean)
    # 幂等摘要仅使用客户端语义输入，不含服务端 IP/时间/自动生成的名称
    req_hash = _request_hash({
        "filename": raw_filename if raw_filename is not None else "",
        "title": title,
        "summary": summary,
        "tags": tags,
        "bodyHash": body_hash,
        "mode": mode,
        "baseHash": base_hash,
        "existingPath": existing_path if existing_path is not None else "",
        "month": month_raw,
        "meta": meta,
        "build": payload.get("build") if isinstance(payload.get("build"), dict) else (payload.get("build") or {}),
        "network": payload.get("network") if isinstance(payload.get("network"), dict) else (payload.get("network") or {}),
    })
    if key:
        existing = database.get_ai_doc_submission_by_idempotency(conn, token["id"], key)
        if existing is not None:
            if existing.get("request_hash") != req_hash:
                _error(409, "idempotency_conflict", "相同 Idempotency-Key 的文档请求内容不一致")
            return _doc_longer_replay(existing)
    _check_rate(token["id"], "md", config)
    ctx = request_context(config, request, now)
    month_folder = _month_folder(ctx["now"], offset) if partition else ""
    md_root = target["md_root"]
    base_hash_for_publish = None
    branch_name = ""
    target_file = None
    if mode == "create":
        target_root = mount + (("/" + month_folder) if partition else "")
        explicit = raw_filename is not None and str(raw_filename).strip()
        if explicit:
            branch_name = sanitize_doc_filename(raw_filename, allow_sub)
        else:
            auto_name = _auto_doc_filename(title or body_clean[:80], ctx, offset)
            branch_name = sanitize_doc_filename(auto_name, allow_sub)
        rel_path = documents.normalize_md_path(target_root + "/" + branch_name)
        if not rel_path.startswith(mount + "/"):
            _error(400, "invalid_path", "目标路径越出 AI 文档目录")
        if partition and not rel_path.startswith(mount + "/" + month_folder + "/"):
            _error(400, "invalid_path", "目标路径不属于自动归档月份目录")
        if folder_sources.has_link_ancestor(md_root, rel_path):
            _error(403, "doc_target_not_writable", "目标目录经过软链接，禁止写入")
        target_file = documents.resolve_md_file(md_root, rel_path)
        if target_file.is_symlink():
            _error(403, "doc_target_not_writable", "目标路径为符号链接", path=rel_path)
        if explicit:
            if target_file.exists():
                current_hash = ""
                if target_file.is_file():
                    try:
                        current_hash = documents.text_hash(documents.read_md_text(target_file))
                    except (OSError, UnicodeError):
                        current_hash = ""
                _error(409, "document_exists", "目标文档已存在", path=rel_path, hash=current_hash)
        else:
            if target_file.exists():
                base_rel = rel_path
                stem = Path(base_rel).stem
                suffix = Path(base_rel).suffix
                counter = 2
                while target_file.exists():
                    candidate_rel = str(Path(base_rel).parent.as_posix()) + "/" + stem + "-" + str(counter) + suffix
                    candidate = documents.resolve_md_file(md_root, candidate_rel)
                    if candidate.is_symlink():
                        _error(403, "doc_target_not_writable", "目标路径为符号链接", path=candidate_rel)
                    rel_path = candidate_rel
                    target_file = candidate
                    counter += 1
                branch_name = Path(rel_path).name
        if not title:
            title = Path(rel_path).stem
        binding = server_config.match_repository(config, rel_path)
        if binding is None or (binding.get("source_mode") or "svn") != "local" or binding.get("read_only") or binding.get("allow_commit") is False:
            _error(403, "doc_target_not_writable", "AI 文档目标仓库不可写")
    else:
        if not base_hash:
            _error(400, "invalid_request", "mode=update 必须提供 baseHash")
        if existing_path is not None and str(existing_path).strip():
            month_folder, sub_path = _parse_existing_path(existing_path, docs_cfg)
            rel_path = documents.normalize_md_path(mount + "/" + sub_path if not partition
                                                    else mount + "/" + month_folder + "/" + sub_path)
        else:
            if not raw_filename or not str(raw_filename).strip():
                _error(400, "invalid_request", "mode=update 请提供 existingPath 或 filename")
            if month_raw and not MONTH_RE.match(month_raw):
                _error(400, "invalid_path", "month 必须为 YYYY-MM")
            if partition:
                month_folder = month_raw or _month_folder(ctx["now"], offset)
            else:
                month_folder = ""
            branch_name = sanitize_doc_filename(raw_filename, allow_sub)
            rel_path = documents.normalize_md_path(
                mount + (("/" + month_folder) if partition else "") + "/" + branch_name
            )
        if not rel_path.startswith(mount + "/"):
            _error(400, "invalid_path", "目标路径越出 AI 文档目录")
        if partition and "/" in rel_path[len(mount) + 1:]:
            first = rel_path[len(mount) + 1:].split("/", 1)[0]
            if not MONTH_RE.match(first):
                _error(400, "invalid_path", "目标路径必须以 YYYY-MM/ 月份目录开头")
            month_folder = first
        if folder_sources.has_link_ancestor(md_root, rel_path):
            _error(403, "doc_target_not_writable", "目标目录经过软链接，禁止写入")
        target_file = documents.resolve_md_file(md_root, rel_path)
        if target_file.is_symlink():
            _error(403, "doc_target_not_writable", "目标路径为符号链接", path=rel_path)
        if not target_file.is_file():
            _error(404, "document_not_found", "待更新文档不存在", path=rel_path)
        try:
            current_text = documents.read_md_text(target_file)
        except (OSError, UnicodeError):
            _error(500, "internal_error", "无法读取目标文档")
        current_hash = documents.text_hash(current_text)
        if not hmac.compare_digest(str(base_hash), str(current_hash)):
            _error(409, "base_hash_mismatch", "baseHash 与当前文档不一致", path=rel_path, currentHash=current_hash)
        base_hash_for_publish = base_hash
        binding = server_config.match_repository(config, rel_path)
        if binding is None or (binding.get("source_mode") or "svn") != "local" or binding.get("read_only") or binding.get("allow_commit") is False:
            _error(403, "doc_target_not_writable", "AI 文档目标仓库不可写")
        if not title:
            title = Path(rel_path).stem
    ctx, build_meta, network, metadata, banner = _build_metadata(
        config, request, token, docs_cfg, month_folder, meta, payload.get("build"), payload.get("network"),
        now=ctx["now"],
    )
    metadata["monthFolder"] = month_folder
    metadata["title"] = title
    final_text = _inject_banner(body_clean, banner, enabled=metadata_banner)
    final_bytes = final_text.encode("utf-8")
    if len(final_bytes) > max_bytes + 4096:
        _error(413, "content_too_large", "写入后文档超过大小限制")
    if mode == "create" and target_file is not None:
        try:
            target_file.parent.mkdir(parents=True, exist_ok=True)
        except OSError as error:
            _error(500, "internal_error", "无法创建归档目录：%s" % error)
    try:
        publish_result = operations.local_publish_content(
            conn, config, md_root, token["owner_user_id"], rel_path, final_text,
            base_hash=base_hash_for_publish,
        )
    except operations.OperationError as error:
        code = (error.extra or {}).get("code") or "doc_publish_failed"
        if error.status == 409:
            if mode == "create":
                _error(409, "document_exists", error.message, path=rel_path)
            _error(409, "base_hash_mismatch", error.message, path=rel_path)
        _error(error.status or 500, code, error.message)
    except documents.MdSaveError as error:
        _error(error.status, "doc_publish_failed", error.message)
    final_hash = publish_result.get("hash") or documents.text_hash(final_text)
    info = {
        "cfg": cfg, "docs": docs_cfg, "mount": mount,
        "repository_id": target["repository_id"], "entry_page": target["entry_page"],
        "base_url": ctx["baseUrl"],
    }
    entry_url, folder_url, month_url, page_url = doc_target_urls(
        config, request, info, month_folder, rel_path
    )
    response = {
        "ok": True,
        "id": None,
        "path": rel_path,
        "monthFolder": month_folder,
        "title": title,
        "mode": mode,
        "hash": final_hash,
        "bodyHash": body_hash,
        "bytes": len(final_bytes),
        "deduplicated": False,
        "entryPage": entry_url,
        "folderUrl": folder_url,
        "monthFolderUrl": month_url,
        "pageUrl": page_url,
        "metadata": metadata,
    }
    timestamp = _stamp(now or ctx["now"])
    try:
        submission_id = database.create_ai_doc_submission(
            conn, token["id"], token["owner_user_id"], rel_path, month_folder, title, mode,
            final_hash, body_hash, req_hash, idempotency_key=key, source_meta=meta,
            summary=summary, tags=tags, source_ip=ctx["sourceIp"], client_ip=ctx["clientIp"],
            forwarded_for=ctx["forwardedFor"], server_addr=ctx["serverAddr"],
            build_by=metadata.get("buildBy") or "", linux_ver=metadata.get("linuxVer") or "",
            build_meta=build_meta, metadata_snapshot=metadata, response_json=None, now=timestamp,
        )
    except sqlite3.IntegrityError:
        if key:
            existing = database.get_ai_doc_submission_by_idempotency(conn, token["id"], key)
            if existing is not None:
                if existing.get("request_hash") == req_hash:
                    return _doc_longer_replay(existing)
                _error(409, "idempotency_conflict", "相同 Idempotency-Key 的文档请求内容不一致")
        raise
    response["id"] = submission_id
    database.set_ai_doc_submission_response(conn, submission_id, response, now=timestamp)
    with conn:
        database.audit(conn, "ai_doc_create" if mode == "create" else "ai_doc_update", "ok",
                       actor_id=token["owner_user_id"], resource=rel_path, client_ip=ctx["sourceIp"])
    return response


def capabilities(config, request, token):
    cfg = _gt_feedback_cfg(config)
    docs_cfg = cfg.get("ai_docs") or {}
    base = _public_base_url(config, request)
    scopes = token.get("_scopes") or token_scopes(token)
    entry_page = docs_cfg.get("entry_page") or server_config._repo_page_name(docs_cfg.get("repository_id") or "GT_知识库")
    mount = docs_cfg.get("mount") or "md/GT_知识库/AI文档"
    mount_parts = [part for part in mount.split("/") if part]
    folder_parts = mount_parts[1:] if mount_parts and mount_parts[0] == "md" else mount_parts
    folder_page = _folder_page_name(folder_parts) if folder_parts else entry_page
    offset = int(docs_cfg.get("timezone_offset_minutes", 480))
    return {
        "ok": True,
        "service": "gt_feedback_ai",
        "version": 1,
        "scopes": scopes,
        "feedback": {"url": "%s/html/md2web_feedback.html" % base},
        "md": {
            "enabled": bool(docs_cfg.get("enabled", True)) and SCOPE_MD in scopes,
            "submitUrl": "%s/gt_feedback/ai/md" % base,
            "repositoryId": docs_cfg.get("repository_id") or "GT_知识库",
            "mount": mount,
            "entryPage": "%s/html/%s" % (base, entry_page),
            "folderUrl": "%s/html/%s" % (base, folder_page),
            "maxBytes": docs_cfg.get("max_bytes", 2 * 1024 * 1024),
            "allowSubfolders": bool(docs_cfg.get("allow_subfolders", False)),
            "partitionByMonth": bool(docs_cfg.get("partition_by_month", True)),
            "monthFolderPattern": "YYYY-MM",
            "metadataBanner": bool(docs_cfg.get("metadata_banner", True)),
            "metadataFields": [
                "submittedAt", "monthFolder", "sourceIp", "serverAddr",
                "linuxVer", "buildBy", "runBy", "project", "workbenchIp", "deviceIp",
            ],
            "timezone": "%s (%s)" % (
                _tz_label(offset),
                ("+" if offset >= 0 else "-") + "%02d:%02d" % (abs(offset) // 60, abs(offset) % 60),
            ),
        },
    }
