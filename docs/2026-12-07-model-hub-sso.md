# atlas 接入 model-hub 统一身份（2026-12-07）

## 结论

atlas 已接通 hub SSO，且**与本地 IAM 并行**：hub 只回答"你是谁"，`atlas_session` 仍由 atlas 自己签发，所以下游的 principal 依赖、租户装配、审计、RBAC 一行没动。

实测链路（本地，API 在 8010）：

```
GET /api/auth/model-hub/login
  → 302 http://127.0.0.1:8791/auth/authorize?client_id=atlas&redirect_uri=...:8010/api/auth/model-hub/callback&state=...&code_challenge=...&code_challenge_method=S256
GET /auth/authorize (带 hub mh_session)
  → 302 ...:8010/api/auth/model-hub/callback?code=...&state=...
GET /api/auth/model-hub/callback
  → 302 /  + Set-Cookie atlas_session=sess-...
GET /api/auth/me
  → {"tenant_id":"org_9b96...","tenant_name":"Michael","username":"michael@local.test","role":"admin"}
```

## 实现

| 文件 | 作用 |
|---|---|
| `src/atlas/api/routers/model_hub_sso.py` | `status` / `login` / `callback` 三个端点 |
| `src/atlas/api/main.py` | 导入并 `include_router`（紧随 `auth_routes`） |
| `tests/test_model_hub_sso.py` | 5 条：未配置 404、PKCE+state、state 不匹配、state 过期、换出 session |
| `frontend/src/pages/Login.tsx` | 探测 `/api/auth/model-hub/status`，`enabled` 才渲染"用 model-hub 账号登录" |
| `frontend/src/locales/{zh-CN,en-US}/common.json` | `auth.login.modelHub` |

身份映射：`username = hub email`，`tenant_id = hub org id`，`tenant_name = org.display_name`，`role = admin`（单人自用；企业进线后再做 org→角色映射）。

## 配置

```bash
# .env（不入仓）
ATLAS_MODEL_HUB_URL=http://127.0.0.1:8791
ATLAS_MODEL_HUB_PROJECT_TOKEN=<hub 项目 token>   # 未配则回退 MODEL_HUB_TOKEN
ATLAS_MODEL_HUB_CLIENT_ID=atlas
# 可选；不配则按请求 host 推导回调地址
# ATLAS_PUBLIC_URL=http://127.0.0.1:8010
```

hub 侧：`PATCH /api/admin/projects/prj_18ffbdc957812fadd8ad3beee7aa9bcb` 的 `allowed_redirect_uris` 设为
`["http://127.0.0.1:*/api/auth/model-hub/callback","http://localhost:*/api/auth/model-hub/callback"]`。
未配 `PROJECT_TOKEN` 时三个端点全部 404，既有登录路径零影响。

## 三个容易踩的点

1. **回调地址不能用固定默认值**。原实现默认 `http://127.0.0.1:8000`，实测端口是 8010，state 能过但 redirect_uri 白名单不匹配。改成优先 `ATLAS_PUBLIC_URL`、否则 `request.base_url` 推导。
2. **`git@github.com:...` 不是合法 uv source**，会报 `relative URL without a base`；uv 要 `https://github.com/...` 或 `ssh://`。仓库是私有，https 靠 macOS keychain 凭证。
3. **仓库 owner 是 `bayernjf` 不是 `bayjf`**。npm scope 用 `@bayjf`，GitHub 仓库仍在 `bayernjf`，Python 的 git 依赖必须写 `bayernjf`。

## 验证门

| 项 | 结果 |
|---|---|
| 后端 `pytest` 全量 | 3151 passed, 224 skipped |
| SSO 单测 | 5 passed |
| 路由快照 / 匿名面 / env 透传守护 | 37 passed（快照重生成 219 routes / 171 paths） |
| 前端 `tsc --noEmit` | 0 error |
| 前端 `vitest` | 1039 passed, 2 skipped |
| 活链路 | login→authorize→callback→`/api/auth/me` 全通 |

## 依赖

`model-hub-client` 从 `path` 改成 git tag：

```toml
model-hub-client = { git = "https://github.com/bayernjf/model-hub.git", tag = "python-client-v0.3.0", subdirectory = "clients/python" }
```

`uv.lock` 已重解到 `0.3.0 (d764a43)`。

## 未做

- loom 的 SSO 仍是"入口级"，未接管 `staff_auth` 的 rbac 门控。
- PyPI 未发布，Python 分发只有 git tag。
