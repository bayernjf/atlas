# -*- coding: utf-8 -*-
"""匿名可达面收口与 allowlist 守护（docs/75 打包 P，U909–U913）。

这批的真产出不是那 5 行门，而是 U909：**"哪些路由不需要凭证就能打"变成一张机器枚举的
表**。多一条（有人新加了无鉴权端点）少一条（有人把公开面收窄了）都红。
S5 这个判断已经在 docs/63 → docs/72 → docs/74 之间漂移过两次，靠人记是记不住的。

反向门（U909 的后半）是这条守护能被相信的唯一理由：临时往 app 上挂一条无鉴权假路由，
守护必须把它抓出来。
"""

from __future__ import annotations

import inspect
import uuid

import pytest
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient
from starlette.routing import Mount

from atlas.api.main import _demo_mock_enabled, _frontend_dist, app
from atlas.harness.runtime import build_base_registry, resolve_database_client
from atlas.security.bootstrap import demo_surface_enabled, read_env_profile

client = TestClient(app)

# 设计如此的公开面：每条各自靠什么成立（不是"平台登录态"，就是"签名/HMAC/无敏感数据"）。
PUBLIC_BY_DESIGN: dict[str, str] = {
    "GET /api/health": "存活探针，无数据",
    "GET /api/ready": "就绪探针（真打 SELECT 1），只回 ok/fail",
    "GET /metrics": "K-C：prod 未配 token→404，配了须 Bearer",
    "POST /api/channels/hooks/shopify/{binding_id}": "公开入站，先 HMAC-SHA256 验签再解析 body",
    "POST /api/channels/inbound/{binding_id}": (
        "公开入站（打包 BO，D-D1 + P1 fail-closed）：binding 必须配 inbound_secret，"
        "先 HMAC 验签（X-Inbound-Signature）再解析 body；未配一律 403，验签失败 401 并限流"
    ),
    "GET /connections/callback": "OAuth 回调，state 不可预测且一次性",
    "POST /api/auth/login": "登录入口本身（有速率门）",
    "GET /api/auth/model-hub/status": "SSO 开关探测：只回 enabled 布尔值",
    "GET /api/auth/model-hub/login": "SSO 入口：必须匿名可达，跳 hub 授权页（PKCE）",
    "GET /api/auth/model-hub/callback": "SSO 回调：靠 state cookie＋PKCE verifier 防伪，未配置即 404",
    "GET /api/approvals/email-view": "邮件深链，签名 capability token＋短时效",
    "POST /api/approvals/email-decision": "邮件深链决策，签名 token＋绑收件人（J-1b）",
    "GET /api/embeds/{token}": "网页嵌入只读面（打包 BQ D76）：同形 HMAC 签名 token＋TTL，验签失败统一 404，投影只含图元信息/变量/最近运行（docs/133 §5）",
}

# 打包 P 收口的五条 demo 模拟面：prod 档必须 404，非 prod 保持原语义。
DEMO_SURFACE = [
    ("post", "/api/demo/shop/login", {"username": "demo", "password": "demo"}),
    ("get", "/api/demo/shop/orders", None),
    ("get", "/api/demo/mock/orders", None),
    ("post", "/api/demo/mock/orders/12345/receipt", {"a": 1}),
    ("get", "/demo/shop", None),
]

# docs/77 R3：非 APIRoute 的匿名面。打包 P 只遍历 APIRoute，把这几条漏在守护之外。
# prod 下由 `gate_openapi_surface` 逐条 404；非 prod 公开，故进 allowlist 而不是删除。
ASGI_PUBLIC_BY_DESIGN: dict[str, str] = {
    "GET /docs": "R3：FastAPI 文档面，prod 由 gate_openapi_surface 404",
    "GET /docs/oauth2-redirect": "R3：Swagger UI 的 oauth2 回调，同上",
    "GET /redoc": "R3：ReDoc 文档面，同上",
    "GET /openapi.json": "R3：OpenAPI 形状，同上",
}
# SPA 的 app.mount("/")：编辑器应用壳/登录页，匿名可载；仅当构建产物存在时注册。
SPA_MOUNT = "MOUNT /"

# docs/89 §12 N-2：`include_router` 挂进来的 A2A 端点（docs/90 ADR T32）以前对守护不可见。
# 逐条写清"它凭什么可以没有平台登录态"，别把"没被看见"混进"设计如此"。
A2A_PUBLIC_BY_DESIGN: dict[str, str] = {
    "GET /api/a2a/agent-card": "A2A 发现面：仅 agent 名称/技能描述，无租户数据",
    "GET /.well-known/agent-card.json": "同上，A2A 规范要求的 well-known 位置",
    "GET /.well-known/agent.json": "同上，旧版 well-known 别名",
    "POST /api/a2a/tasks": (
        "非平台会话鉴权，但自带 Bearer（`ATLAS_A2A_TASK_TOKEN`）；"
        "prod 未配即 fail-closed、非 prod 放行＋WARNING（`a2a/router.py:48-58`）"
    ),
}

# 收口前一直在开门、且已由 J-3e 守住的三条：证明改共用函数没把老门的语义改坏。
LEGACY_DEMO_SURFACE = [
    ("get", "/api/demo/mock/shopify-admin/webhooks.json", None),
    ("post", "/api/demo/mock/shopify-admin/webhooks.json",
     {"webhook": {"topic": "orders/paid", "address": "https://example.test/u909", "format": "json"}}),
]


def _endpoint_is_gated(endpoint) -> bool:
    """endpoint 是否自带平台鉴权依赖或 demo 档位门（对 APIRoute / starlette Route 同判）。"""
    annotations = getattr(endpoint, "__annotations__", {})
    if any("Principal" in str(value) for value in annotations.values()):
        return True
    try:
        source = inspect.getsource(endpoint)
    except (OSError, TypeError):  # pragma: no cover - 动态端点，理论上不会出现
        source = ""
    return "_demo_mock_enabled" in source


def _walk_routes(routes, found: set[str]) -> None:
    """递归走路由树：`include_router` 挂进来的端点不是平铺 APIRoute，必须钻进容器看。

    docs/89 §12 N-2：FastAPI 把 `app.include_router(r)` 表示成 `app.routes` 里的**一个**
    `_IncludedRouter` 容器（真路由在它的 `original_router.routes` 里）。平铺遍历
    `app.routes` 因此对 router 挂载的端点整体失明——A2A 那 4 条就是这样"在守护里不存在、
    在活服务上 200"的。
    """
    for route in routes:
        inner = getattr(route, "original_router", None)
        if inner is not None:
            _walk_routes(getattr(inner, "routes", []), found)
            continue
        if isinstance(route, Mount):
            found.add(f"MOUNT {route.path or '/'}")  # Mount("/") 的 path 为空串
            continue
        endpoint = getattr(route, "endpoint", None)
        if endpoint is None or _endpoint_is_gated(endpoint):
            continue
        methods = getattr(route, "methods", None) or set()
        for method in sorted(m for m in methods if m != "HEAD"):
            found.add(f"{method} {getattr(route, 'path', '')}")


def anonymous_surface() -> set[str]:
    """枚举"既无平台鉴权依赖、也无 demo 档位门"的**整张 ASGI 面**（含 router 挂载的端点）。

    docs/77 R3：打包 P 只遍历 `APIRoute`，把 `/docs`、`/redoc`、`/openapi.json` 与 SPA 的
    `app.mount("/")` 漏在守护之外——"匿名可达面由机器枚举守护"在整张 ASGI 面上不成立。
    这里把非 `APIRoute`（starlette `Route` / `Mount`）也纳入。
    docs/89 §12 N-2：同一句话又栽了一次——`include_router` 的端点在 `app.routes` 里是嵌套
    容器，平铺遍历看不见；现由 `_walk_routes` 递归解决，并有正向对照测试钉住。
    """
    found: set[str] = set()
    _walk_routes(app.routes, found)
    return found


def expected_public_surface() -> set[str]:
    expected = set(PUBLIC_BY_DESIGN) | set(ASGI_PUBLIC_BY_DESIGN) | set(A2A_PUBLIC_BY_DESIGN)
    if _frontend_dist() is not None:  # 与 import 期 app.mount 的判定同源
        expected.add(SPA_MOUNT)
    return expected


@pytest.fixture(autouse=True)
def _neutral_profile():
    """每条用例自带档位，不继承机器上残留的 ATLAS_ENV。"""
    import os

    saved = os.environ.get("ATLAS_ENV")
    os.environ["ATLAS_ENV"] = "dev"
    os.environ.pop("ATLAS_ENABLE_DEMO_MOCK", None)
    yield
    if saved is None:
        os.environ.pop("ATLAS_ENV", None)
    else:
        os.environ["ATLAS_ENV"] = saved
    os.environ.pop("ATLAS_ENABLE_DEMO_MOCK", None)


# --- U909 allowlist 守护 ---------------------------------------------------

def test_u909_anonymous_surface_is_exactly_the_public_by_design_allowlist():
    surface = anonymous_surface()
    expected = expected_public_surface()
    assert surface == expected, (
        f"多了：{sorted(surface - expected)}；少了：{sorted(expected - surface)}"
    )


def test_u909_reverse_gate_a_new_unauthenticated_route_is_caught():
    """反向门：挂一条无鉴权假路由上去，守护必须把它点名——否则上面的绿是假的。"""
    from starlette.responses import JSONResponse

    def _probe() -> JSONResponse:  # 签名里没有 Principal，函数体里没有档位门
        return JSONResponse({"probe": True})

    before = anonymous_surface()
    app.add_api_route("/api/__u909_probe__", _probe, methods=["GET"])
    try:
        after = anonymous_surface()
        assert "GET /api/__u909_probe__" in after, "植了缺陷守护却没红＝这条守护不可信"
        assert after - before == {"GET /api/__u909_probe__"}, after - before
    finally:
        app.router.routes = [r for r in app.router.routes
                             if getattr(r, "path", "") != "/api/__u909_probe__"]
    assert anonymous_surface() == before, "探针没摘干净会污染后续用例"


def test_r3_asgi_surface_beyond_apiroute_is_enumerated():
    """R3 守护：非 APIRoute 的匿名面（FastAPI 文档面）必须进枚举，否则口径又窄回去。"""
    surface = anonymous_surface()
    assert set(ASGI_PUBLIC_BY_DESIGN) <= surface, (
        f"文档面没进整张 ASGI 面枚举：{sorted(set(ASGI_PUBLIC_BY_DESIGN) - surface)}"
    )


def test_n2_router_mounted_endpoints_are_enumerated():
    """docs/89 §12 N-2 的正向对照：`include_router` 挂进来的端点必须被枚举到。

    它们在 `app.routes` 里是**一个容器**（`original_router.routes` 才是那 4 条），所以平铺
    遍历会把整块对外面藏起来——"多一条少一条都红"这句话在 router 挂载面上就假了。这条测试
    守的是**枚举方式本身**：以后谁把 `_walk_routes` 的递归改回去，这里先红。
    """
    surface = anonymous_surface()
    assert set(A2A_PUBLIC_BY_DESIGN) <= surface, (
        f"router 挂载的端点没进枚举：{sorted(set(A2A_PUBLIC_BY_DESIGN) - surface)}"
    )
    # 平铺遍历应当看不见它们——若哪天 FastAPI 改成平铺，上面那条仍绿，这里给信号。
    flat = {f"{m} {r.path}" for r in app.routes if isinstance(r, APIRoute)
            for m in (getattr(r, "methods", None) or set()) if m != "HEAD"}
    assert not (flat & set(A2A_PUBLIC_BY_DESIGN)), (
        "FastAPI 已把 include_router 平铺进 app.routes：递归可保留，但本用例的第二断言需删"
    )


def test_r3_openapi_surface_is_closed_in_prod(monkeypatch):
    """R3 行为：prod 且未开 demo 面时，匿名者拿不到 OpenAPI 形状。"""
    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.delenv("ATLAS_ENABLE_DEMO_MOCK", raising=False)
    for path in ("/docs", "/docs/oauth2-redirect", "/redoc", "/openapi.json"):
        response = client.get(path)
        assert response.status_code == 404, f"{path} 在 prod 仍可达：{response.status_code}"
        assert response.json().get("detail") == "Not Found"


def test_r3_openapi_surface_stays_open_in_dev():
    for path in ("/docs", "/redoc", "/openapi.json"):
        assert client.get(path).status_code == 200, f"{path} 在 dev 被误关"


def test_r3_demo_flag_reopens_the_openapi_surface(monkeypatch):
    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.setenv("ATLAS_ENABLE_DEMO_MOCK", "1")
    assert client.get("/openapi.json").status_code == 200


# --- docs/77 R2 运行期演示适配器收口 --------------------------------------

def test_r2_prod_without_demo_flag_registers_no_demo_adapters(monkeypatch):
    """prod 未开 demo 面：shop/database 不注册（图里选不到），且不回退内置演示库。"""
    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.delenv("ATLAS_ENABLE_DEMO_MOCK", raising=False)
    monkeypatch.delenv("ATLAS_DATABASE_URL", raising=False)
    assert demo_surface_enabled() is False
    db_client = resolve_database_client(demo_surface_enabled())
    assert db_client is None, "prod 未配 ATLAS_DATABASE_URL 时不应回退内置 SQLite 演示库"
    ids = {
        item["id"]
        for item in build_base_registry(demo_surface_enabled(), db_client).list_adapters()
    }
    assert "shop" not in ids, "prod 未开 demo 面却仍装配了进程内 DemoShopService"
    assert "database" not in ids
    assert {"http", "message", "memory"} <= ids, "非演示适配器不应被误摘"
    assert "web-playwright" not in ids, (
        "docs/89 §14 N-1：route 级闸门挡不住 3xx 跳转，真浏览器不得进 prod 运行期"
    )


def test_u1130_prod_with_demo_mock_on_registers_web(monkeypatch):
    """U1130：真浏览器只由 `ATLAS_ENABLE_DEMO_MOCK` 这一把闸决定——prod 显式开演示面才有。

    钉的是"没有第三条悄悄打开它的路"：既不是默认开、也不是按别的适配器在册与否猜。
    """
    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.setenv("ATLAS_ENABLE_DEMO_MOCK", "1")
    monkeypatch.delenv("ATLAS_DATABASE_URL", raising=False)
    assert demo_surface_enabled() is True
    registry = build_base_registry(True, resolve_database_client(True))
    assert "web-playwright" in {item["id"] for item in registry.list_adapters()}


def test_u1131_prod_registry_exposes_no_web_adapter(monkeypatch):
    """U1131：prod 档的适配器发现投影里没有任何 web 型适配器、也取不到 web-playwright。

    `list_adapters()` 是 `GET /api/adapters` 与 MCP `atlas_list_adapters` 共用的同一份装配
    （docs/91 §3），所以"图里选不到浏览器工具"是装配层事实，不是前端藏起来。
    """
    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.delenv("ATLAS_ENABLE_DEMO_MOCK", raising=False)
    monkeypatch.delenv("ATLAS_DATABASE_URL", raising=False)
    registry = build_base_registry(False, None)
    listed = registry.list_adapters()
    assert {item["id"] for item in listed} == {"http", "message", "memory"}
    assert not [item for item in listed if item["type"] == "web"], listed
    with pytest.raises(KeyError):
        registry.get("web-playwright")


def test_r2_demo_surface_registers_shop_and_database(monkeypatch):
    """dev（或 prod 显式开 demo 面）：演示适配器照旧装配。"""
    monkeypatch.setenv("ATLAS_ENV", "dev")
    monkeypatch.delenv("ATLAS_DATABASE_URL", raising=False)
    assert demo_surface_enabled() is True
    db_client = resolve_database_client(demo_surface_enabled())
    assert db_client is not None, "演示面应回退内置 SQLite 演示库"
    ids = {
        item["id"]
        for item in build_base_registry(demo_surface_enabled(), db_client).list_adapters()
    }
    assert {"shop", "database"} <= ids
    assert "web-playwright" in ids, "演示面（dev）真浏览器照常可用（docs/89 §14）"


def test_r2_prod_with_real_database_url_keeps_database_without_shop(monkeypatch):
    """prod 配了真 ATLAS_DATABASE_URL：database 保留（真连接），shop 仍不装配。"""
    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.delenv("ATLAS_ENABLE_DEMO_MOCK", raising=False)
    monkeypatch.setenv(
        "ATLAS_DATABASE_URL", "postgresql+psycopg://u:p@127.0.0.1:5432/target_db"
    )
    db_client = resolve_database_client(demo_surface_enabled())
    assert db_client is not None
    ids = {
        item["id"]
        for item in build_base_registry(demo_surface_enabled(), db_client).list_adapters()
    }
    assert "database" in ids
    assert "shop" not in ids
    assert "web-playwright" not in ids, (
        "真连接 database 不改变 web 的判定：它跟的是演示面开关，不是别的适配器在册"
    )


# --- 打包 ZQ Q2：prod 未注入 registry 拒绝静默 SQLite 兜底 --------------------

def test_q2_prod_without_registry_refuses_silent_demo_fallback(monkeypatch):
    """prod 且未开 demo 面：run_graph 不传 registry 时显式拒绝，不静默打进 SQLite 演示库。"""
    from atlas.graph.loader import _resolve_registry

    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.delenv("ATLAS_ENABLE_DEMO_MOCK", raising=False)
    assert demo_surface_enabled() is False
    with pytest.raises(RuntimeError, match="静默回退内置 SQLite 演示适配器"):
        _resolve_registry(None)


def test_q2_demo_surface_allows_default_registry(monkeypatch):
    """demo 档未注入 registry：兜底默认演示适配器表照常可用（行为不变）。"""
    from atlas.graph.loader import _resolve_registry

    monkeypatch.setenv("ATLAS_ENV", "dev")
    monkeypatch.delenv("ATLAS_DATABASE_URL", raising=False)
    assert demo_surface_enabled() is True
    reg = _resolve_registry(None)
    ids = {item["id"] for item in reg.list_adapters()}
    assert {"shop", "database", "web-playwright"} <= ids


# --- U910 prod 档逐条 404 --------------------------------------------------

def test_u910_every_demo_surface_route_is_404_under_prod(monkeypatch):
    monkeypatch.setenv("ATLAS_ENV", "prod")
    assert read_env_profile() == "prod"
    for method, path, body in DEMO_SURFACE + LEGACY_DEMO_SURFACE:
        response = _call(method, path, body)
        assert response.status_code == 404, f"{method.upper()} {path} 在 prod 仍可达：{response.status_code}"
        assert response.json().get("detail") == "Not Found", f"{path} 泄露了存在性：{response.text[:80]}"


def test_u910b_the_single_switch_reopens_the_whole_surface(monkeypatch):
    """`ATLAS_ENABLE_DEMO_MOCK=1` 是唯一开闸方式，且它一次开全——不留半开状态。"""
    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.setenv("ATLAS_ENABLE_DEMO_MOCK", "1")
    assert _demo_mock_enabled() is True
    assert _call("post", "/api/demo/shop/login", {"username": "demo", "password": "demo"}).status_code == 200


def test_u910c_platform_auth_routes_are_untouched_by_the_gate(monkeypatch):
    """门只管 demo 面：prod 档下业务端点仍是 401，不是 404（否则排障会说谎）。"""
    monkeypatch.setenv("ATLAS_ENV", "prod")
    assert client.get("/api/graphs").status_code == 401
    assert client.get("/api/schedules").status_code == 401


# --- U1391 /api/demo/reset 环境门（docs/125 §3.7，审查发现 #14） ------------

def _admin_token() -> str:
    from atlas.iam.deps import session_store
    from atlas.iam.principals import authenticate

    principal = authenticate("admin-a", "admin123")
    assert principal is not None
    return session_store.issue(principal)


def test_u1391_demo_reset_is_404_under_prod_when_surface_closed(monkeypatch):
    """prod＋面关：reset 对登录管理员也必须 404；门始终在 administer（含 U1146 轮换门）之后。"""
    from atlas.iam.deps import session_store, user_store

    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.delenv("ATLAS_ENABLE_DEMO_MOCK", raising=False)
    assert _demo_mock_enabled() is False

    # 1) 无凭证：administer 依赖先挡 → 401，环境门根本不跑到。
    assert client.post("/api/demo/reset").status_code == 401, "administer 必须先于环境门"

    # 2) 引导口令会话：U1146 首登改密门在 require() 依赖内、先于端点体 → 403 而非 404。
    bootstrap = _admin_token()
    try:
        blocked = client.post(
            "/api/demo/reset", headers={"Authorization": f"Bearer {bootstrap}"}
        )
        assert blocked.status_code == 403, blocked.text
        assert blocked.json()["detail"]["code"] == "AUTH_PASSWORD_CHANGE_REQUIRED"
    finally:
        session_store.revoke(bootstrap)

    # 3) 真实部署形态（本人已改密）：过了 administer 才轮到环境门 → 404，与同族 mock 路由同形。
    # 不能真调 set_password 盖轮换位：它会 revoke admin-a 全部会话，而别的测试模块
    # （test_api_schedules 等）在 pytest 收集期就签发了模块级 Bearer 令牌，真改密会跨文件 401。
    # 改为打桩 user_store.get 返回带轮换位的账号副本；monkeypatch 用例结束自动还原，零全局污染。
    real_get = user_store.get

    def _rotated_get(tenant_id: str, username: str):
        account = real_get(tenant_id, username)
        if account is not None and username == "admin-a":
            return account.model_copy(
                update={"password_rotated_at": "2026-01-01T00:00:00+00:00"}
            )
        return account

    monkeypatch.setattr(user_store, "get", _rotated_get)
    token = _admin_token()
    try:
        response = client.post(
            "/api/demo/reset", headers={"Authorization": f"Bearer {token}"}
        )
    finally:
        session_store.revoke(token)
    assert response.status_code == 404, response.text
    assert response.json().get("detail") == "Not Found"


def test_u1391_demo_reset_reopens_with_the_single_switch_under_prod(monkeypatch):
    """prod＋ATLAS_ENABLE_DEMO_MOCK=1：唯一开闸方式同样放开 reset（登录管理员 200）。"""
    from atlas.iam.deps import session_store

    monkeypatch.setenv("ATLAS_ENV", "prod")
    monkeypatch.setenv("ATLAS_ENABLE_DEMO_MOCK", "1")
    assert _demo_mock_enabled() is True
    token = _admin_token()
    try:
        response = client.post("/api/demo/reset", headers={"Authorization": f"Bearer {token}"})
    finally:
        session_store.revoke(token)
    assert response.status_code == 200, response.text
    assert response.json() == {"reset": True}


def test_u1391_demo_reset_still_works_in_dev_for_admin():
    """默认 dev profile：登录管理员 reset 语义零变化（既有约 25 处 TestClient 调用的锚点）。"""
    from atlas.iam.deps import session_store

    assert _demo_mock_enabled() is True
    token = _admin_token()
    try:
        response = client.post("/api/demo/reset", headers={"Authorization": f"Bearer {token}"})
    finally:
        session_store.revoke(token)
    assert response.status_code == 200, response.text
    assert response.json() == {"reset": True}


# --- U911 非 prod 零变化 ---------------------------------------------------

def test_u911_dev_profile_keeps_the_trial_flow():
    assert _demo_mock_enabled() is True
    login = _call("post", "/api/demo/shop/login", {"username": "demo", "password": "demo"})
    assert login.status_code == 200 and login.json() == {"logged_in": True}
    assert _call("get", "/api/demo/shop/orders", None).status_code == 200
    assert _call("get", "/api/demo/mock/orders", None).status_code == 401, "X-Demo-Token 检查不能被门替掉"
    echo = _call("post", "/api/demo/mock/orders/12345/receipt", {"amount": 299})
    assert echo.status_code == 200 and echo.json()["body"] == {"amount": 299}
    console = client.get("/demo/shop")
    assert console.status_code == 200 and "text/html" in console.headers["content-type"]


# --- U912 D-2 的档位归一（那才是真 fail-open） -----------------------------

def test_u912_uppercase_prod_is_not_silently_treated_as_dev():
    """改前实况：`os.getenv("ATLAS_ENV") != "prod"` 把 `PROD` 判成"非 prod"⇒ 匿名面全开。"""
    import os

    os.environ["ATLAS_ENV"] = "PROD"
    assert read_env_profile() == "prod", "档位读取器本身大小写不敏感"
    assert _demo_mock_enabled() is False, "大写 PROD 被当成非 prod＝demo 面在 prod 静默开门"
    assert client.get("/demo/shop").status_code == 404
    assert client.get("/api/health").status_code == 200, "真公开面不受影响"


def test_u912b_an_invalid_profile_raises_instead_of_defaulting_open():
    import os

    os.environ["ATLAS_ENV"] = "production"
    with pytest.raises(ValueError):
        read_env_profile()
    with pytest.raises(ValueError):
        _demo_mock_enabled()


# --- U913 老三条不回归 -----------------------------------------------------

def test_u913_legacy_guarded_routes_still_404_in_dev_of_the_wrong_profile():
    """dev 档下老三条照常工作（防止把共用函数改坏后只有新面受益/只有老面坏掉）。"""
    listing = _call("get", "/api/demo/mock/shopify-admin/webhooks.json", None)
    assert listing.status_code == 200
    created = _call(
        "post", "/api/demo/mock/shopify-admin/webhooks.json",
        {"webhook": {"topic": "orders/paid",
                     "address": f"https://example.test/u913-{uuid.uuid4().hex[:8]}", "format": "json"}},
    )
    assert created.status_code == 200, created.text


def _call(method: str, path: str, body: dict | None):
    lowered = method.lower()
    if lowered == "get":
        return client.get(path)
    return client.post(path, json=body if body is not None else {})
