import base64
import io
import json
import os
import shutil
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from server import auth as server_auth  # noqa: E402
from server import config as server_config  # noqa: E402
from server import database as server_database  # noqa: E402
from server import documents as server_documents  # noqa: E402
from server import gt_feedback_ai  # noqa: E402
import serve as server_serve  # noqa: E402


class GtFeedbackAiTestBase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="md2web-gt-feedback-"))
        self.docs = self.tmp / "docs"
        (self.docs / "md" / "GT_知识库").mkdir(parents=True)
        (self.docs / "html" / "images").mkdir(parents=True)
        (self.docs / "html" / "uploads").mkdir(parents=True)
        (self.docs / "index.html").write_text("<html>ok</html>", encoding="utf-8")
        self.conn = server_database.connect(self.tmp / "data" / "db.sqlite3")
        server_database.migrate(self.conn)
        server_database.ensure_admin(self.conn)
        self.rebuilds = []
        self.config = server_config.load_config(self.write_config(), self.docs)
        self.auth = server_auth.AuthService(self.conn, None, self.config)
        self.auth.on_startup()
        from server.app import create_app
        self.app = create_app(
            self.config, self.conn, self.auth, self.docs,
            on_config_changed=lambda: (self.rebuilds.append(1) or True),
        )
        self.client = self.app.test_client()
        gt_feedback_ai.reset_rate_limits()

    def tearDown(self):
        self.conn.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def write_config(self, overrides=None):
        data = {
            "server": {"bind": "127.0.0.1", "port": 8882},
            "auth": {
                "url": "https://svn.example.invalid/svn/accounts/auth-check/",
                "credential_group": "default",
                "session_hours": 8,
                "idle_minutes": 30,
            },
            "storage": {
                "database": "../data/md2web.sqlite3",
                "workspaces": "../data/workspaces",
            },
            "repositories": [{
                "id": "GT_知识库",
                "mount": "md/GT_知识库",
                "sourceMode": "local",
                "url": "",
                "group": "GT",
                "allowCommit": True,
            }],
            "gtFeedback": {
                "enabled": True,
                "publicBaseUrl": "http://10.150.71.102:8882",
                "aiDocs": {
                    "enabled": True,
                    "repositoryId": "GT_知识库",
                    "mount": "md/GT_知识库/AI文档",
                    "entryPage": "index_GT_知识库.html",
                    "maxBytes": 1024 * 1024,
                    "allowSubfolders": False,
                    "partitionByMonth": True,
                    "metadataBanner": True,
                    "timezoneOffsetMinutes": 480,
                    "trustedProxies": [],
                    "recordForwardedFor": False,
                    "feedbackPer10Min": 100,
                    "mdPerHour": 100,
                },
            },
        }
        if overrides:
            data.update(overrides)
        path = self.tmp / "config" / "server.local.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return path

    def csrf(self):
        self.client.post("/__auth/login", json={"username": "admin", "password": "admin"})
        return self.client.get("/__auth/session").get_json()["csrfToken"]

    def create_token(self, scopes=None, owner_id=1, author="AI 助手（QLAKE 工作台）", expires_days=None):
        csrf = self.csrf()
        payload = {
            "name": "qlake_workbench",
            "ownerUserId": owner_id,
            "authorName": author,
            "scopes": scopes or ["feedback:write", "md:write"],
        }
        if expires_days is not None:
            payload["expiresDays"] = expires_days
        resp = self.client.post(
            "/__admin/feedback-tokens", json=payload, headers={"X-CSRF-Token": csrf}
        )
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        return resp.get_json()

    def auth_headers(self, token, extra=None):
        headers = {"Authorization": "Bearer " + token}
        if extra:
            headers.update(extra)
        return headers


class GtFeedbackAiDatabaseConfigTests(GtFeedbackAiTestBase):
    def test_migration_v15_and_sqlite_compat(self):
        self.assertEqual(server_database.SCHEMA_VERSION, 15)
        self.assertEqual(server_database.sqlite_compat_issues(server_database.MIGRATION_V15_SQL), [])
        columns = [row[1] for row in self.conn.execute("PRAGMA table_info(feedback)")]
        for name in ("source", "ai_token_id", "idempotency_key", "request_hash", "source_meta"):
            self.assertIn(name, columns)
        tables = {row[0] for row in self.conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        self.assertIn("feedback_ai_tokens", tables)
        self.assertIn("ai_doc_submissions", tables)
        for row in self.conn.execute("SELECT type, name, sql FROM sqlite_master WHERE type IN ('index', 'trigger', 'view')"):
            if row[2]:
                self.assertEqual(server_database.sqlite_compat_issues(row[2], row[0]), [], row[1])

    def test_gt_feedback_config_validation_and_roundtrip(self):
        payload = server_config.config_to_json(self.config)
        self.assertEqual(payload["gtFeedback"]["aiDocs"]["mount"], "md/GT_知识库/AI文档")
        self.assertEqual(payload["gtFeedback"]["aiDocs"]["entryPage"], "index_GT_知识库.html")
        loaded = server_config.save_config(self.config["path"], payload, self.docs, create_mounts=False)
        self.assertEqual(loaded["gt_feedback"]["ai_docs"]["repository_id"], "GT_知识库")
        # 兼容 html/index_*.html 写法的入口页，并统一规范为文件名
        html_page_overrides = json.loads(json.dumps(payload["gtFeedback"]))
        html_page_overrides["aiDocs"]["entryPage"] = "html/index_GT_知识库.html"
        path = self.write_config({"gtFeedback": html_page_overrides})
        html_cfg = server_config.load_config(path, self.docs)
        self.assertEqual(html_cfg["gt_feedback"]["ai_docs"]["entry_page"], "index_GT_知识库.html")
        public = server_config.public_config(html_cfg)
        self.assertEqual(public["gtFeedback"], {"enabled": True})
        self.assertNotIn("md2fb_", json.dumps(public))
        bad_cases = [
            {"gtFeedback": {"aiDocs": {"entryPage": "index_wrong.html"}}},
            {"gtFeedback": {"aiDocs": {"maxBytes": 10}}},
            {"gtFeedback": {"aiDocs": {"trustedProxies": ["not-an-ip"]}}},
            {"gtFeedback": {"aiDocs": {"trustedProxies": {"bad": True}}}},
            {"gtFeedback": {"aiDocs": []}},
            {"gtFeedback": {"aiDocs": {"mount": "md/../escape"}}},
        ]
        for overrides in bad_cases:
            path = self.write_config(overrides)
            with self.assertRaises(server_config.ConfigError):
                server_config.load_config(path, self.docs)
        self.assertTrue(any(prefix.startswith("/gt_feedback/") for prefix in server_serve.WRITE_PREFIXES))

    def test_preview_server_rejects_gt_feedback_write(self):
        server, port = server_serve.make_server(self.docs, "127.0.0.1", 0)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            request = urllib.request.Request(
                "http://127.0.0.1:%d/gt_feedback/ai" % port,
                data=b'{"title":"t","body":"b"}',
                headers={"Content-Type": "application/json", "Authorization": "Bearer x"},
            )
            with self.assertRaises(urllib.error.HTTPError) as ctx:
                opener.open(request)
            self.assertEqual(ctx.exception.code, 403)
            payload = json.loads(ctx.exception.read().decode("utf-8"))
            self.assertEqual(payload["code"], "read_only_preview")
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2)

    def test_feedback_frontend_contains_ai_badge_anchor_and_safe_page_link(self):
        source = (ROOT / "web" / "md2web-feedback.js").read_text(encoding="utf-8")
        self.assertIn("AI 提交", source)
        self.assertIn("feedback-ai-meta", source)
        self.assertIn('id="feedback-', source)
        self.assertIn("if (!/^md\\//.test(value))", source)


class GtFeedbackAiTokenTests(GtFeedbackAiTestBase):
    def test_admin_token_lifecycle_and_auth_errors(self):
        self.assertEqual(self.client.get("/__admin/feedback-tokens").status_code, 401)
        self.assertEqual(self.client.post("/__admin/feedback-tokens", json={}).status_code, 401)
        created = self.create_token(['feedback:write'], expires_days=30)
        self.assertTrue(created["token"].startswith("md2fb_"))
        self.assertEqual(len(created["prefix"]), 12)
        self.assertNotIn("tokenHash", created)
        listing = self.client.get("/__admin/feedback-tokens").get_json()
        self.assertEqual(len(listing["tokens"]), 1)
        token_row = listing["tokens"][0]
        self.assertEqual(token_row["prefix"], created["prefix"])
        self.assertEqual(token_row["scopes"], ["feedback:write"])
        self.assertNotIn("token", token_row)
        self.assertNotIn("tokenHash", token_row)
        headers = self.auth_headers(created["token"])
        info = self.client.get("/gt_feedback/ai", headers=headers)
        self.assertEqual(info.status_code, 200)
        self.assertEqual(info.get_json()["scopes"], ["feedback:write"])
        self.assertFalse(info.get_json()["md"]["enabled"])
        # missing/invalid token
        self.assertEqual(self.client.get("/gt_feedback/ai").status_code, 401)
        self.assertEqual(self.client.get("/gt_feedback/ai", headers={"Authorization": "Bearer bad"}).status_code, 401)
        # scope 不足
        resp = self.client.post("/gt_feedback/ai/md", json={"filename": "a.md", "content": "# a\n"},
                                headers=headers)
        self.assertEqual(resp.status_code, 403)
        # 撤销后 403
        csrf = self.csrf()
        revoke = self.client.post("/__admin/feedback-tokens/revoke", json={"id": created["id"]},
                                  headers={"X-CSRF-Token": csrf})
        self.assertEqual(revoke.status_code, 200)
        self.assertNotIn("_name", revoke.get_json())
        revoked_row = self.client.get("/__admin/feedback-tokens").get_json()["tokens"][0]
        self.assertFalse(revoked_row["enabled"])
        self.assertTrue(revoked_row["revokedAt"])
        self.assertEqual(self.client.post("/gt_feedback/ai", json={"title": "标题", "body": "描述"},
                                          headers=headers).status_code, 403)
        actions = [dict(row) for row in self.conn.execute(
            "SELECT action, result, resource, actor_id FROM audit_events"
            " WHERE action LIKE 'feedback_token_%' ORDER BY id")]
        self.assertEqual([row["action"] for row in actions],
                         ["feedback_token_create", "feedback_token_revoke"])
        self.assertIn("qlake_workbench", actions[0]["result"])
        self.assertIn("qlake_workbench", actions[1]["result"])
        self.assertEqual(actions[0]["resource"], str(created["id"]))
        self.assertEqual(actions[0]["actor_id"], 1)
        # 管理员接口仍需登录 + CSRF
        other = self.app.test_client()
        self.assertEqual(other.get("/__admin/feedback-tokens").status_code, 401)
        self.assertEqual(other.post("/__admin/feedback-tokens", json={"ownerUserId": 1}).status_code, 401)

    def test_expired_and_disabled_owner_tokens_rejected(self):
        created = self.create_token(['feedback:write'])
        token = created["token"]
        with self.conn:
            self.conn.execute(
                "UPDATE feedback_ai_tokens SET expires_at = ? WHERE id = ?",
                ("2000-01-01T00:00:00Z", created["id"]),
            )
        resp = self.client.post("/gt_feedback/ai", json={"title": "标题", "body": "描述"},
                                headers=self.auth_headers(token))
        self.assertEqual(resp.status_code, 401)
        with self.conn:
            self.conn.execute("UPDATE feedback_ai_tokens SET expires_at = NULL WHERE id = ?", (created["id"],))
            self.conn.execute("UPDATE users SET disabled = 1 WHERE id = 1")
        resp = self.client.post("/gt_feedback/ai", json={"title": "标题", "body": "描述"},
                                headers=self.auth_headers(token))
        self.assertEqual(resp.status_code, 403)
        with self.conn:
            self.conn.execute("UPDATE users SET disabled = 0 WHERE id = 1")


class GtFeedbackAiFeedbackTests(GtFeedbackAiTestBase):
    def test_ai_feedback_submit_idempotency_assets_and_rate_limit(self):
        token = self.create_token(["feedback:write"])['token']
        headers = self.auth_headers(token, {"Idempotency-Key": "feedback-key-1"})
        png = base64.b64encode(b"PNG-DATA").decode("ascii")
        image = self.client.post("/gt_feedback/ai/image", json={"type": "image/png", "data": png}, headers=headers)
        self.assertEqual(image.status_code, 200, image.get_data(as_text=True))
        image_path = image.get_json()["path"]
        pdf = base64.b64encode(b"PDF-DATA").decode("ascii")
        attachment = self.client.post("/gt_feedback/ai/attachment",
                                      json={"name": "定位日志.txt", "data": pdf}, headers=headers)
        self.assertEqual(attachment.status_code, 200, attachment.get_data(as_text=True))
        attachment_path = attachment.get_json()["path"]
        bad_attachment = self.client.post("/gt_feedback/ai/attachment",
                                          json={"name": "evil.html", "data": pdf}, headers=headers)
        self.assertEqual(bad_attachment.status_code, 415)
        payload = {
            "title": "AI 反馈：寄存器异常",
            "body": "复现步骤...\n实际结果...",
            "page": "md/GT_知识库/AI文档/2026-12/示例.md",
            "images": [image_path, "html/images/missing.png", "../etc/passwd"],
            "attachments": [attachment_path],
            "meta": {"assistant": "qlake_workbench", "sessionId": "ses_1", "traceId": "tr_1", "bad": "ignored"},
        }
        resp = self.client.post("/gt_feedback/ai", json=payload, headers=headers)
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        created = resp.get_json()
        self.assertTrue(created["ok"])
        self.assertEqual(created["source"], "ai")
        self.assertFalse(created["deduplicated"])
        self.assertIn("#feedback-%d" % created["id"], created["url"])
        replay = self.client.post("/gt_feedback/ai", json=payload, headers=headers).get_json()
        self.assertEqual(replay["id"], created["id"])
        self.assertTrue(replay["deduplicated"])
        changed = dict(payload)
        changed["body"] = "不同描述"
        conflict = self.client.post("/gt_feedback/ai", json=changed, headers=headers)
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.get_json()["code"], "idempotency_conflict")
        items = self.client.get("/__feedback").get_json()["feedback"]
        self.assertEqual(len(items), 1)
        item = items[0]
        self.assertEqual(item["source"], "ai")
        self.assertEqual(item["author_name"], "AI 助手（QLAKE 工作台）")
        self.assertEqual(item["images"], [image_path])
        self.assertEqual(item["attachments"], [attachment_path])
        self.assertEqual(item["source_meta"]["traceId"], "tr_1")
        self.assertNotIn("bad", item["source_meta"])
        self.assertNotIn("ai_token_id", item)
        self.assertNotIn("request_hash", item)
        audit = dict(self.conn.execute(
            "SELECT action, result, actor_id, resource, client_ip FROM audit_events"
            " WHERE action = 'feedback_create' AND resource = ? ORDER BY id DESC LIMIT 1",
            (str(created["id"]),),
        ).fetchone())
        self.assertEqual(audit["result"], "ok")
        self.assertEqual(audit["actor_id"], 1)
        self.assertEqual(audit["client_ip"], "127.0.0.1")
        # 与网页反馈一致：超长标题/正文截断；meta 过大拒绝
        too_big_meta = dict((key, "测" * 200) for key in (
            "assistant", "client", "model", "sessionId", "traceId", "pageUrl", "user", "tool"))
        self.assertEqual(self.client.post(
            "/gt_feedback/ai", json={"title": "元数据过大的反馈", "body": "描述", "meta": too_big_meta},
            headers=self.auth_headers(token)).status_code, 400)
        long_resp = self.client.post(
            "/gt_feedback/ai",
            json={"title": "长" * 210, "body": "A" * 8010, "page": "md/" + "x" * 400},
            headers=self.auth_headers(token),
        )
        self.assertEqual(long_resp.status_code, 200, long_resp.get_data(as_text=True))
        long_item = next(row for row in self.client.get("/__feedback").get_json()["feedback"]
                         if row["id"] == long_resp.get_json()["id"])
        self.assertEqual(len(long_item["title"]), 200)
        self.assertEqual(len(long_item["body"]), 8000)
        self.assertEqual(len(long_item["page"]), 300)
        # rate limit
        self.config["gt_feedback"]["ai_docs"]["feedback_per_10_min"] = 1
        gt_feedback_ai.reset_rate_limits()
        first_ok = self.client.post("/gt_feedback/ai", json={"title": "限速一", "body": "描述"},
                                    headers=self.auth_headers(token))
        self.assertEqual(first_ok.status_code, 200)
        limited = self.client.post("/gt_feedback/ai", json={"title": "限速二", "body": "描述"},
                                   headers=self.auth_headers(token))
        self.assertEqual(limited.status_code, 429)
        self.assertIn("Retry-After", limited.headers)
        self.config["gt_feedback"]["ai_docs"]["feedback_per_10_min"] = 100
        # validation
        bad = self.client.post("/gt_feedback/ai", json={"title": "x", "body": ""},
                               headers=self.auth_headers(token))
        self.assertEqual(bad.status_code, 400)


class GtFeedbackAiDocTests(GtFeedbackAiTestBase):
    def _md_token(self):
        return self.create_token(["feedback:write", "md:write"])["token"]

    def _post_md(self, token, payload, headers=None):
        h = self.auth_headers(token)
        if headers:
            h.update(headers)
        return self.client.post("/gt_feedback/ai/md", json=payload, headers=h)

    def test_create_md_banner_month_folder_and_replay(self):
        token = self._md_token()
        payload = {
            "filename": "QLAKE工作台使用说明.md",
            "title": "QLAKE 工作台使用说明",
            "content": "# QLAKE 工作台使用说明\n\n本文由 QLAKE 工作台 AI 自动生成。\n",
            "summary": "核心操作说明",
            "tags": ["QLAKE", "AI生成"],
            "meta": {"assistant": "qlake_workbench", "sessionId": "ses_1", "traceId": "tr_doc_1", "user": "wangfan"},
            "build": {
                "project": "PZZ-V100R001", "appRevision": "7249", "sdkRevision": "7291",
                "linuxVer": "CentOS Linux release 7.8.2003",
                "buildBy": "wangfan @ Fri Dec 25 16:57:45 CST 2026",
                "runBy": "wangfan @ Fri Dec 25 16:59:46 CST 2026",
                "regdbVersion": "QLAKE_V100R001_B01D014",
            },
            "network": {"workbenchIp": "10.150.71.102", "deviceIp": "192.168.10.20", "hostname": "qlake-workbench-01"},
        }
        resp = self._post_md(token, payload, {"Idempotency-Key": "md-key-1"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        body = resp.get_json()
        self.assertTrue(body["ok"])
        self.assertFalse(body["deduplicated"])
        self.assertTrue(body["rebuildQueued"])
        month = body["monthFolder"]
        self.assertRegex(month, r"^\d{4}-(0[1-9]|1[0-2])$")
        expected_path = "md/GT_知识库/AI文档/%s/QLAKE工作台使用说明.md" % month
        self.assertEqual(body["path"], expected_path)
        self.assertIn("index_GT_知识库.html#/md/", body["pageUrl"])
        self.assertTrue(body["monthFolderUrl"].endswith("index_GT_知识库_AI文档_%s.html" % month))
        self.assertEqual(body["metadata"]["sourceIp"], "127.0.0.1")
        self.assertEqual(body["metadata"]["serverAddr"], "10.150.71.102:8882")
        self.assertEqual(body["metadata"]["buildBy"], payload["build"]["buildBy"])
        self.assertEqual(body["metadata"]["linuxVer"], payload["build"]["linuxVer"])
        target = self.docs / expected_path
        self.assertTrue(target.is_file())
        text = target.read_text(encoding="utf-8")
        self.assertEqual(text.count("<!-- gt-ai-doc-meta:begin -->"), 1)
        self.assertEqual(text.count("<!-- gt-ai-doc-meta:end -->"), 1)
        self.assertIn("QLAKE 工作台使用说明", text.split("<!-- gt-ai-doc-meta:begin -->")[0])
        self.assertIn("- 归档目录：" + month, text)
        self.assertIn("- 来源 IP：127.0.0.1", text)
        self.assertIn("- Linux VER：CentOS Linux release 7.8.2003", text)
        self.assertIn("- Build By：wangfan @ Fri Dec 25 16:57:45 CST 2026", text)
        self.assertIn("- 工作台 IP：10.150.71.102（调用方声明）", text)
        self.assertIn("- 设备 IP：192.168.10.20（调用方声明）", text)
        self.assertIn("- 提交用户：wangfan（AI 助手（QLAKE 工作台））", text)
        self.assertIn("- Project：PZZ-V100R001（APP r7249 / SDK r7291 / RegDB QLAKE\\_V100R001\\_B01D014）", text)
        self.assertIn("- Trace ID：tr\\_doc\\_1", text)
        self.assertEqual(body["hash"], server_documents.text_hash(text))
        self.assertEqual(body["bodyHash"], server_documents.text_hash(payload["content"]))
        # DB row
        row = server_database.get_ai_doc_submission(self.conn, body["id"])
        self.assertEqual(row["month_folder"], month)
        self.assertEqual(row["source_ip"], "127.0.0.1")
        self.assertEqual(row["client_ip"], "127.0.0.1")
        self.assertEqual(row["build_by"], payload["build"]["buildBy"])
        self.assertEqual(row["linux_ver"], "CentOS Linux release 7.8.2003")
        self.assertEqual(row["build_meta"], payload["build"])
        self.assertEqual(row["metadata_snapshot"]["serverAddr"], "10.150.71.102:8882")
        self.assertEqual(row["response"]["id"], body["id"])
        audit = dict(self.conn.execute(
            "SELECT action, result, actor_id, resource, client_ip FROM audit_events"
            " WHERE action = 'ai_doc_create' AND resource = ? ORDER BY id DESC LIMIT 1",
            (expected_path,),
        ).fetchone())
        self.assertEqual(audit["result"], "ok")
        self.assertEqual(audit["actor_id"], 1)
        self.assertEqual(audit["client_ip"], "127.0.0.1")
        # rebuild callback scheduled
        deadline = time.time() + 2
        while not self.rebuilds and time.time() < deadline:
            time.sleep(0.02)
        self.assertTrue(self.rebuilds)
        # idempotent replay
        replay = self._post_md(token, payload, {"Idempotency-Key": "md-key-1"})
        self.assertEqual(replay.status_code, 200, replay.get_data(as_text=True))
        replay_body = replay.get_json()
        self.assertEqual(replay_body["id"], body["id"])
        self.assertEqual(replay_body["path"], expected_path)
        self.assertTrue(replay_body["deduplicated"])
        self.assertFalse(replay_body["rebuildQueued"])
        self.assertEqual(replay_body["metadata"]["submittedAt"], body["metadata"]["submittedAt"])
        self.assertEqual(replay_body["metadata"]["sourceIp"], "127.0.0.1")
        self.assertEqual(replay_body["metadata"]["buildBy"], payload["build"]["buildBy"])
        # same key different payload
        changed = dict(payload)
        changed["content"] = "# 改过的内容\n"
        conflict = self._post_md(token, changed, {"Idempotency-Key": "md-key-1"})
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.get_json()["code"], "idempotency_conflict")

    def test_md_rate_limit_and_idempotent_replay_not_limited(self):
        token = self._md_token()
        self.config["gt_feedback"]["ai_docs"]["md_per_hour"] = 1
        gt_feedback_ai.reset_rate_limits()
        payload = {"filename": "限速文档.md", "content": "# 限速\n"}
        first = self._post_md(token, payload, {"Idempotency-Key": "rate-key-1"})
        self.assertEqual(first.status_code, 200, first.get_data(as_text=True))
        replay = self._post_md(token, payload, {"Idempotency-Key": "rate-key-1"})
        self.assertEqual(replay.status_code, 200, replay.get_data(as_text=True))
        self.assertTrue(replay.get_json()["deduplicated"])
        limited = self._post_md(token, {"filename": "限速文档2.md", "content": "# 限速2\n"})
        self.assertEqual(limited.status_code, 429)
        self.assertIn("Retry-After", limited.headers)
        audit = dict(self.conn.execute(
            "SELECT action, result FROM audit_events WHERE action = 'ai_doc_create'"
            " ORDER BY id DESC LIMIT 1").fetchone())
        self.assertEqual(audit["result"], "failed:rate_limited")
        self.config["gt_feedback"]["ai_docs"]["md_per_hour"] = 100
        gt_feedback_ai.reset_rate_limits()

    def test_month_folder_cross_boundary_auto_creates_new_directory(self):
        token = self._md_token()
        with mock.patch.object(gt_feedback_ai, "_utcnow",
                               return_value=datetime(2026, 12, 31, 16, 0, tzinfo=timezone.utc)):
            resp = self._post_md(token, {"filename": "跨年.md", "content": "# 跨年\n"})
        self.assertEqual(resp.status_code, 200, resp.get_data(as_text=True))
        self.assertEqual(resp.get_json()["monthFolder"], "2027-01")
        self.assertTrue((self.docs / "md" / "GT_知识库" / "AI文档" / "2027-01" / "跨年.md").is_file())
        with mock.patch.object(gt_feedback_ai, "_utcnow",
                               return_value=datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)):
            resp2 = self._post_md(token, {"filename": "另一月.md", "content": "# 另一月\n"})
        self.assertEqual(resp2.status_code, 200, resp2.get_data(as_text=True))
        self.assertEqual(resp2.get_json()["monthFolder"], "2026-12")
        self.assertTrue((self.docs / "md" / "GT_知识库" / "AI文档" / "2026-12" / "另一月.md").is_file())

    def test_update_replaces_banner_and_validates_conflicts(self):
        token = self._md_token()
        created = self._post_md(token, {
            "filename": "更新文档.md",
            "content": "# 标题\n\n旧内容\n",
            "build": {"buildBy": "wangfan @ old"},
        }).get_json()
        month = created["monthFolder"]
        existing = "%s/更新文档.md" % month
        wrong = self._post_md(token, {
            "mode": "update", "existingPath": existing, "baseHash": "0" * 64,
            "content": "# 标题\n\n新内容\n",
        })
        self.assertEqual(wrong.status_code, 409)
        self.assertEqual(wrong.get_json()["code"], "base_hash_mismatch")
        # collision create
        dup = self._post_md(token, {"filename": "更新文档.md", "content": "# 重复\n"})
        self.assertEqual(dup.status_code, 409)
        self.assertEqual(dup.get_json()["code"], "document_exists")
        updated = self._post_md(token, {
            "mode": "update", "existingPath": existing, "baseHash": created["hash"],
            "content": "# 标题\n\n新内容\n",
            "build": {"buildBy": "wangfan @ new", "linuxVer": "CentOS Linux release 7.8.2003"},
        })
        self.assertEqual(updated.status_code, 200, updated.get_data(as_text=True))
        updated_body = updated.get_json()
        self.assertEqual(updated_body["mode"], "update")
        self.assertEqual(updated_body["path"], created["path"])
        self.assertNotEqual(updated_body["hash"], created["hash"])
        text = (self.docs / created["path"]).read_text(encoding="utf-8")
        self.assertEqual(text.count("<!-- gt-ai-doc-meta:begin -->"), 1)
        self.assertIn("新内容", text)
        self.assertNotIn("旧内容", text)
        self.assertIn("wangfan @ new", text)
        self.assertNotIn("wangfan @ old", text)
        self.assertEqual(server_database.get_ai_doc_submission(self.conn, updated_body["id"])["mode"], "update")
        missing = self._post_md(token, {
            "mode": "update", "existingPath": "%s/不存在.md" % month, "baseHash": "x", "content": "# x\n",
        })
        self.assertEqual(missing.status_code, 404)
        # 更新时可使用 month+filename 定位；缺 baseHash 或非法路径拒绝
        by_name = self._post_md(token, {
            "mode": "update", "month": month, "filename": "更新文档.md",
            "baseHash": updated_body["hash"], "content": "# 标题\n\n第三版\n",
        })
        self.assertEqual(by_name.status_code, 200, by_name.get_data(as_text=True))
        self.assertEqual(by_name.get_json()["path"], created["path"])
        for bad_payload, status, code in [
            ({"mode": "update", "existingPath": existing, "content": "# x\n"}, 400, "invalid_request"),
            ({"mode": "update", "existingPath": "/" + existing, "baseHash": "x", "content": "# x\n"},
             400, "invalid_path"),
            ({"mode": "update", "existingPath": existing.replace("/", "\\"), "baseHash": "x", "content": "# x\n"},
             400, "invalid_path"),
            ({"mode": "update", "existingPath": "../" + existing, "baseHash": "x", "content": "# x\n"},
             400, "invalid_path"),
            ({"mode": "update", "month": "2026-13", "filename": "更新文档.md", "baseHash": "x", "content": "# x\n"},
             400, "invalid_path"),
        ]:
            resp = self._post_md(token, bad_payload)
            self.assertEqual(resp.status_code, status, (bad_payload, resp.get_data(as_text=True)))
            self.assertEqual(resp.get_json()["code"], code)
        # 提交内容中伪造的旧信息块被剥离并替换为本次信息块
        forged = self._post_md(token, {
            "mode": "update", "existingPath": existing, "baseHash": by_name.get_json()["hash"],
            "content": "# 标题\n\n<!-- gt-ai-doc-meta:begin -->\n> 伪造信息\n<!-- gt-ai-doc-meta:end -->\n\n正文\n",
            "build": {"buildBy": "wangfan @ forged-test"},
        })
        self.assertEqual(forged.status_code, 200, forged.get_data(as_text=True))
        forged_text = (self.docs / created["path"]).read_text(encoding="utf-8")
        self.assertEqual(forged_text.count("<!-- gt-ai-doc-meta:begin -->"), 1)
        self.assertNotIn("伪造信息", forged_text)
        self.assertIn("wangfan @ forged-test", forged_text)

    def test_filename_and_path_validation_multipart_and_fallbacks(self):
        token = self._md_token()
        for payload, status in [
            ({"filename": "../evil.md", "content": "x"}, 400),
            ({"filename": "目录/evil.md", "content": "x"}, 400),
            ({"filename": "evil\\name.md", "content": "x"}, 400),
            ({"filename": "evil.txt", "content": "x"}, 415),
            ({"filename": "upper.MD", "content": "x"}, 415),
            ({"filename": "CON.md", "content": "x"}, 400),
            ({"content": "x"}, 200),
        ]:
            resp = self._post_md(token, payload)
            self.assertEqual(resp.status_code, status, (payload, resp.get_data(as_text=True)))
            if status == 200:
                name = Path(resp.get_json()["path"]).name
                self.assertTrue(name.startswith("AI-"))
                self.assertTrue(name.endswith(".md"))
        # no filename auto name + fallback Build By
        created = self._post_md(token, {"title": "自动命名", "content": "正文\n"}).get_json()
        self.assertIn("AI-", created["path"])
        text = (self.docs / created["path"]).read_text(encoding="utf-8")
        self.assertIn("Build By：AI 助手（QLAKE 工作台） @ ", text)
        # buildBy missing fallback metadata
        self.assertTrue(created["metadata"]["buildBy"].startswith("AI 助手（QLAKE 工作台） @ "))
        # invalid build/network
        self.assertEqual(self._post_md(token, {"filename": "n.md", "content": "x",
                                               "network": {"deviceIp": "999.1.1.1"}}).status_code, 400)
        self.assertEqual(self._post_md(token, {"filename": "n2.md", "content": "x",
                                               "build": {"buildBy": "x" * 200}}).status_code, 400)
        # multipart
        multipart = self.client.post(
            "/gt_feedback/ai/md",
            data={
                "file": (io.BytesIO("# 上传文档\n\n内容\n".encode("utf-8")), "上传文档.md"),
                "title": "上传测试",
                "meta": json.dumps({"assistant": "qlake_workbench"}),
                "build": json.dumps({"linuxVer": "CentOS Linux release 7.8.2003", "buildBy": "wangfan @ mp"}),
            },
            headers=self.auth_headers(token),
            content_type="multipart/form-data",
        )
        self.assertEqual(multipart.status_code, 200, multipart.get_data(as_text=True))
        mp_body = multipart.get_json()
        self.assertTrue(mp_body["path"].endswith("/上传文档.md"))
        mp_text = (self.docs / mp_body["path"]).read_text(encoding="utf-8")
        self.assertIn("Build By：wangfan @ mp", mp_text)
        bad_mp = self.client.post(
            "/gt_feedback/ai/md",
            data={"file": (io.BytesIO(b"x"), "bad.txt")},
            headers=self.auth_headers(token),
            content_type="multipart/form-data",
        )
        self.assertEqual(bad_mp.status_code, 415)
        bad_utf8 = self.client.post(
            "/gt_feedback/ai/md",
            data={"file": (io.BytesIO(b"\xff\xfe"), "bad.md")},
            headers=self.auth_headers(token),
            content_type="multipart/form-data",
        )
        self.assertEqual(bad_utf8.status_code, 400)
        # 自动文件名在同一秒内冲突时追加序号
        fixed = datetime(2026, 12, 25, 8, 0, 0, tzinfo=timezone.utc)
        with mock.patch.object(gt_feedback_ai, "_utcnow", return_value=fixed):
            first_auto = self._post_md(token, {"title": "同名自动文档", "content": "第一份\n"})
            second_auto = self._post_md(token, {"title": "同名自动文档", "content": "第二份\n"})
        self.assertEqual(first_auto.status_code, 200, first_auto.get_data(as_text=True))
        self.assertEqual(second_auto.status_code, 200, second_auto.get_data(as_text=True))
        self.assertNotEqual(first_auto.get_json()["path"], second_auto.get_json()["path"])
        self.assertTrue(second_auto.get_json()["path"].endswith("-2.md"))
        # 构建信息块总长度限制在 1.5 KB 内，极端字段自动裁剪且仍保留标记与核心字段
        huge = self._post_md(token, {
            "filename": "横幅长度限制.md",
            "content": "# 横幅长度限制\n\n正文\n",
            "meta": {"user": "测" * 200, "traceId": "追踪" * 100, "sessionId": "会话" * 100},
            "build": {
                "project": "项" * 80, "linuxVer": "版" * 120, "buildBy": "构" * 160,
                "runBy": "运" * 160, "appRevision": "1" * 80, "sdkRevision": "2" * 80,
                "regdbVersion": "3" * 80,
            },
            "network": {"workbenchIp": "10.150.71.102", "deviceIp": "192.168.10.20",
                        "deviceIps": ["192.168.10.20", "192.168.10.21"], "hostname": "qlake-workbench-01"},
        })
        self.assertEqual(huge.status_code, 200, huge.get_data(as_text=True))
        huge_text = (self.docs / huge.get_json()["path"]).read_text(encoding="utf-8")
        start = huge_text.index("<!-- gt-ai-doc-meta:begin -->")
        end = huge_text.index("<!-- gt-ai-doc-meta:end -->") + len("<!-- gt-ai-doc-meta:end -->")
        banner = huge_text[start:end]
        self.assertLessEqual(len(banner.encode("utf-8")), 1536)
        self.assertIn("生成时间：", banner)
        self.assertIn("Linux VER：", banner)
        self.assertIn("Build By：", banner)

    def test_trusted_proxy_ip_extraction_and_target_not_writable(self):
        from flask import request as flask_request
        cfg = self.config["gt_feedback"]["ai_docs"]
        cfg["trusted_proxies"] = ["10.0.0.1"]
        cfg["record_forwarded_for"] = True
        with self.app.test_request_context(
            "/", headers={"X-Forwarded-For": "203.0.113.5, 10.0.0.2"},
            environ_base={"REMOTE_ADDR": "10.0.0.1"},
        ):
            ctx = gt_feedback_ai.request_context(self.config, flask_request)
        self.assertEqual(ctx["sourceIp"], "10.0.0.1")
        self.assertEqual(ctx["clientIp"], "203.0.113.5")
        self.assertEqual(ctx["forwardedFor"], "203.0.113.5, 10.0.0.2")
        with self.app.test_request_context(
            "/", headers={"X-Forwarded-For": "203.0.113.5"},
            environ_base={"REMOTE_ADDR": "198.51.100.9"},
        ):
            ctx2 = gt_feedback_ai.request_context(self.config, flask_request)
        self.assertEqual(ctx2["clientIp"], "198.51.100.9")
        self.assertEqual(ctx2["forwardedFor"], "")
        # 可信代理场景写入文档：来源 IP 保留 TCP 对端，同时记录客户端 IP 与代理链
        token = self._md_token()
        proxied = self._post_md(
            token, {"filename": "代理来源.md", "content": "# 代理来源\n"},
            {"X-Forwarded-For": "203.0.113.5, 10.0.0.2"},
        )
        self.assertEqual(proxied.status_code, 200, proxied.get_data(as_text=True))
        proxied_body = proxied.get_json()
        self.assertEqual(proxied_body["metadata"]["sourceIp"], "127.0.0.1")
        # Flask test_client 默认 REMOTE_ADDR 为 127.0.0.1，不在可信代理列表，不采信 XFF
        self.assertEqual(proxied_body["metadata"]["clientIp"], "127.0.0.1")
        self.assertEqual(proxied_body["metadata"].get("forwardedFor"), None)
        # 非本地仓库拒绝写入
        self.config["repositories"][0]["source_mode"] = "svn"
        resp = self._post_md(token, {"filename": "本地校验.md", "content": "# x\n"})
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(resp.get_json()["code"], "doc_target_not_writable")
        self.config["repositories"][0]["source_mode"] = "local"
        # capability
        info = self.client.get("/gt_feedback/ai", headers=self.auth_headers(token)).get_json()
        self.assertEqual(info["service"], "gt_feedback_ai")
        self.assertTrue(info["md"]["enabled"])
        self.assertEqual(info["md"]["mount"], "md/GT_知识库/AI文档")
        self.assertEqual(info["md"]["monthFolderPattern"], "YYYY-MM")
        self.assertEqual(info["md"]["timezone"], "CST (+08:00)")

    def test_health_endpoint_and_cors_preflight(self):
        health_resp = self.client.get("/gt_feedback/ai/health")
        self.assertEqual(health_resp.status_code, 200)
        self.assertEqual(health_resp.headers.get("Access-Control-Allow-Origin"), "*")
        data = health_resp.get_json()
        self.assertTrue(data["ok"])
        self.assertEqual(data["service"], "md2web")
        self.assertTrue(data["feedbackEnabled"])
        self.assertTrue(data["aiDocsEnabled"])
        self.assertEqual(data["endpoints"]["feedback"], "/gt_feedback/ai")
        self.assertEqual(data["endpoints"]["article"], "/gt_feedback/ai/md")
        self.assertEqual(data["aiDocs"]["repositoryId"], "GT_知识库")

        opt_resp = self.client.open("/gt_feedback/ai/md", method="OPTIONS")
        self.assertIn(opt_resp.status_code, (200, 204))
        self.assertEqual(opt_resp.headers.get("Access-Control-Allow-Origin"), "*")
        self.assertIn("Authorization", opt_resp.headers.get("Access-Control-Allow-Headers", ""))


if __name__ == "__main__":
    unittest.main()
