# -*- coding: utf-8 -*-
"""model-hub 统一身份接入：/api/auth/model-hub/login 与 /callback。

覆盖四件事：未配置即 404（既有登录零影响）、login 产出 PKCE+state、
state 不匹配被拒、callback 换到身份后签发 atlas 自己的 sess-token。
"""

from __future__ import annotations

import base64
import json
import time
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient

import atlas.api.routers.model_hub_sso as mh
from atlas.api.main import app
from atlas.iam.deps import SESSION_COOKIE, session_store

anon = TestClient(app)


class _FakeClient:
    def __init__(self, token_set):
        self._token_set = token_set
        self.seen: dict[str, str] = {}

    def authorize_url(self, state: str, *, code_challenge: str = "") -> str:
        self.seen = {"state": state, "code_challenge": code_challenge}
        return (
            "http://127.0.0.1:8791/auth/authorize"
            f"?client_id=atlas&state={state}&code_challenge={code_challenge}"
            "&code_challenge_method=S256"
        )

    def exchange_code(self, code: str, code_verifier: str = ""):
        self.seen.update({"code": code, "code_verifier": code_verifier})
        return self._token_set


def _token_set():
    from model_hub_client.auth import SsoTokenSet

    return SsoTokenSet(
        access_token="at-1",
        refresh_token="rt-1",
        expires_in=3600,
        user={"id": "usr_1", "email": "michael@local.test", "display_name": "Michael"},
        org={"id": "org_1", "slug": "personal", "display_name": "Personal"},
    )


def test_login_returns_404_without_project_token(monkeypatch):
    monkeypatch.delenv("ATLAS_MODEL_HUB_PROJECT_TOKEN", raising=False)
    res = anon.get("/api/auth/model-hub/login", follow_redirects=False)
    assert res.status_code == 404


def test_login_redirects_with_pkce_and_state_cookie(monkeypatch):
    monkeypatch.setenv("ATLAS_MODEL_HUB_PROJECT_TOKEN", "ptok")
    fake = _FakeClient(_token_set())
    monkeypatch.setattr(mh, "_client", lambda request, **kwargs: fake)

    res = anon.get("/api/auth/model-hub/login", follow_redirects=False)
    assert res.status_code == 302
    query = parse_qs(urlparse(res.headers["location"]).query)
    assert query["client_id"] == ["atlas"]
    assert query["code_challenge_method"] == ["S256"]
    assert fake.seen["state"] == query["state"][0]
    assert fake.seen["code_challenge"] == query["code_challenge"][0]
    assert mh.STATE_COOKIE in res.cookies


def test_callback_rejects_mismatched_state(monkeypatch):
    monkeypatch.setenv("ATLAS_MODEL_HUB_PROJECT_TOKEN", "ptok")
    monkeypatch.setattr(mh, "_client", lambda: _FakeClient(_token_set()))

    res = anon.get(
        "/api/auth/model-hub/callback?code=c1&state=forged", follow_redirects=False
    )
    assert res.status_code == 400


def test_callback_rejects_expired_state(monkeypatch):
    monkeypatch.setenv("ATLAS_MODEL_HUB_PROJECT_TOKEN", "ptok")
    monkeypatch.setattr(mh, "_client", lambda: _FakeClient(_token_set()))

    stale = base64.urlsafe_b64encode(
        json.dumps({"state": "s1", "verifier": "v1", "exp": int(time.time()) - 10}).encode()
    ).rstrip(b"=").decode()
    anon.cookies.set(mh.STATE_COOKIE, stale)
    try:
        res = anon.get(
            "/api/auth/model-hub/callback?code=c1&state=s1", follow_redirects=False
        )
        assert res.status_code == 400
    finally:
        anon.cookies.clear()


def test_callback_issues_atlas_session(monkeypatch):
    monkeypatch.setenv("ATLAS_MODEL_HUB_PROJECT_TOKEN", "ptok")
    fake = _FakeClient(_token_set())
    monkeypatch.setattr(mh, "_client", lambda request, **kwargs: fake)

    state = base64.urlsafe_b64encode(
        json.dumps(
            {"state": "s2", "verifier": "ver-2", "exp": int(time.time()) + 60}
        ).encode()
    ).rstrip(b"=").decode()
    anon.cookies.set(mh.STATE_COOKIE, state)
    try:
        res = anon.get(
            "/api/auth/model-hub/callback?code=code-2&state=s2", follow_redirects=False
        )
    finally:
        anon.cookies.clear()

    assert res.status_code == 302
    assert res.headers["location"] == "/"
    session_token = res.cookies.get(SESSION_COOKIE)
    assert session_token and session_token.startswith("sess-")
    assert fake.seen["code"] == "code-2"
    assert fake.seen["code_verifier"] == "ver-2"

    principal = session_store.principal_for_token(session_token)
    assert principal is not None
    assert principal.username == "michael@local.test"
    assert principal.tenant_id == "org_1"
    assert principal.role.value == "admin"
    session_store.revoke(session_token)
