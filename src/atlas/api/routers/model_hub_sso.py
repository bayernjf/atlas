"""model-hub 统一身份接入（/api/auth/model-hub/*）。

与本地账号登录并行：hub 只证明"你是谁"，atlas 仍签发自己的 sess-token，
所以下游的 principal 依赖、审计与租户装配全部不变。

未配置 ``ATLAS_MODEL_HUB_PROJECT_TOKEN`` 时端点返回 404，既有登录路径零影响。
"""

from __future__ import annotations

import base64
import json
import os
import secrets
import time

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import RedirectResponse
from model_hub_client.auth import SsoClient, UserAuthError, create_pkce_pair

from atlas.iam.deps import SESSION_COOKIE, session_store
from atlas.iam.principals import Principal, Role

router: APIRouter = APIRouter()

STATE_COOKIE = "atlas_hub_state"
STATE_TTL_SECONDS = 300


def _hub_url() -> str:
    return (os.environ.get("ATLAS_MODEL_HUB_URL") or "http://127.0.0.1:8791").rstrip("/")


def _hub_public_url() -> str:
    """Browser-reachable hub origin for the authorize redirect.

    Inside Docker ``ATLAS_MODEL_HUB_URL`` is typically a service name; the
    authorize leg is a browser navigation, while the code exchange stays on the
    internal URL.
    """
    return (os.environ.get("ATLAS_MODEL_HUB_PUBLIC_URL") or _hub_url()).rstrip("/")


def _project_token() -> str:
    # 优先专用变量；否则复用产品侧早已配好的 MODEL_HUB_TOKEN（同一个项目 token）。
    return os.environ.get("ATLAS_MODEL_HUB_PROJECT_TOKEN") or os.environ.get(
        "MODEL_HUB_TOKEN", ""
    )


def _public_url(request: Request) -> str:
    # 显式配置优先；否则按当前请求推导，换端口/容器/反代都不用改配置。
    configured = os.environ.get("ATLAS_PUBLIC_URL")
    if configured:
        return configured.rstrip("/")
    return str(request.base_url).rstrip("/")


def _secure(request: Request) -> bool:
    return _public_url(request).startswith("https://")


def _client(request: Request, *, browser: bool = False) -> SsoClient:
    return SsoClient(
        hub_url=_hub_public_url() if browser else _hub_url(),
        project_token=_project_token(),
        self_slug=os.environ.get("ATLAS_MODEL_HUB_CLIENT_ID", "atlas"),
        redirect_uri=f"{_public_url(request)}/api/auth/model-hub/callback",
    )


def _decode_state(raw: str | None) -> dict | None:
    if not raw:
        return None
    try:
        claims = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)))
    except (ValueError, json.JSONDecodeError):
        return None
    if not isinstance(claims.get("exp"), int) or claims["exp"] <= int(time.time()):
        return None
    return claims


@router.get("/api/auth/model-hub/status")
def status() -> dict[str, bool]:
    """登录页用它决定是否渲染"用 model-hub 登录"：只是开关，不泄露 token。"""
    return {"enabled": bool(_project_token())}


@router.get("/api/auth/model-hub/login")
def login(request: Request) -> RedirectResponse:
    if not _project_token():
        raise HTTPException(status_code=404, detail="model-hub SSO is not configured")

    pkce = create_pkce_pair()
    state = secrets.token_urlsafe(16)
    payload = base64.urlsafe_b64encode(
        json.dumps(
            {"state": state, "verifier": pkce.verifier, "exp": int(time.time()) + STATE_TTL_SECONDS}
        ).encode()
    ).rstrip(b"=").decode()
    response = RedirectResponse(
        _client(request, browser=True).authorize_url(state, code_challenge=pkce.challenge), status_code=302
    )
    # SameSite=Lax：浏览器从 hub 顶层导航回来时仍会带上这个 cookie。
    response.set_cookie(
        STATE_COOKIE,
        payload,
        max_age=STATE_TTL_SECONDS,
        httponly=True,
        samesite="lax",
        path="/api/auth/model-hub",
        secure=_secure(request),
    )
    return response


@router.get("/api/auth/model-hub/callback")
def callback(request: Request, code: str = "", state: str = "") -> RedirectResponse:
    if not _project_token():
        raise HTTPException(status_code=404, detail="model-hub SSO is not configured")

    stored = _decode_state(request.cookies.get(STATE_COOKIE))
    if not code or not state or not stored or stored.get("state") != state:
        raise HTTPException(status_code=400, detail="invalid SSO state; start the sign-in again")

    try:
        tokens = _client(request).exchange_code(code, stored.get("verifier"))
    except UserAuthError as err:
        raise HTTPException(status_code=502, detail=f"model-hub sign-in failed ({err.code})") from err

    user = tokens.user or {}
    org = tokens.org or {}
    username = str(user.get("email") or user.get("id") or "")
    if not username:
        raise HTTPException(status_code=502, detail="model-hub returned no identity")

    principal = Principal(
        tenant_id=str(org.get("id") or "model-hub"),
        tenant_name=str(org.get("display_name") or org.get("slug") or "model-hub"),
        username=username,
        display_name=str(user.get("display_name") or username),
        # 单人自用：hub 账号即管理员。企业进线后再按 org 角色映射。
        role=Role.ADMIN,
    )
    session_token = session_store.issue(principal)

    response = RedirectResponse("/", status_code=302)
    response.delete_cookie(STATE_COOKIE, path="/api/auth/model-hub")
    response.set_cookie(
        SESSION_COOKIE,
        session_token,
        httponly=True,
        samesite="strict",
        secure=_secure(request),
        path="/",
    )
    return response
