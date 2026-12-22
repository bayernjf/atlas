# Atlas Python 后端迁移 TypeScript 方案（2026-12-22）

> 状态：**方案讨论稿 / 未立项、未开工**。本文只定义迁移设计与验收口径，不改代码、不改依赖、不触发排期。
> 范围：`atlas` 后端 Python（`src/atlas/`、`tests/`）→ TypeScript/Node；`frontend/` 不改写。
> 关联：姊妹方案见 loom 仓 `docs/34_Python后端迁移TypeScript方案-2026-12-22.md`。建议 **loom 先行做样板，atlas 后迁**；本迁移不阻塞 Tier 0 第三部分 MVP（接入底座走 HTTP/MCP/A2A，与实现语言无关）。
> 决策原则：先兼容、后替换；一次只迁移一个垂直切片；迁移期间不夹带新功能、不顺手处理 `docs/14` / `docs/126` / A-xx 待办。

## 1. 结论先行

- **技术上可迁**：依赖中没有 pandas/numpy/torch 这类不可替代的 Python 科学计算栈；最重的 LangGraph 只落在 `graph/loader.py` 一处，LiteLLM 收敛在 `llm/metering.py` 一个出口。
- **建议目标栈**：Node 24 LTS + TypeScript strict + **Fastify + Zod** + `pg` + **Kysely**；数据库保持现有 PostgreSQL（pgvector）schema 与 SQL migration；测试用 Vitest + Fastify inject + 真 PG16 契约测试。
- **不建议同时重写 atlas 与 loom**：atlas 包含图执行运行时、中断恢复、录制回放、A2A/MCP，风险明显高于 loom。先由 loom 建立 TS 公共约定（校验、错误信封、迁移、测试、可观测），atlas 再复用。
- **不要在第三部分 MVP 接入底座前启动全量迁移**；若 owner 要点工，先只做第 2 节的 S0 spike，不改生产路径。

## 2. 当前基线（2026-12-22 实测）

| 项 | 现状 |
| --- | --- |
| 语言/框架 | Python 3.11+；FastAPI 0.141、uvicorn、Pydantic 2.13 |
| 代码规模 | `src/atlas` 261 个 `.py`、`tests` 250 个 `.py`；源码约 56.6k 行、测试约 68.2k 行；约 219 处路由装饰器 |
| Web/API | REST `/api/*`、SSE、OpenAPI；已有 `scripts/api_surface_snapshot.py` 可做接口面基线 |
| 图运行时 | `graph/loader.py`（约 4.3k 行）用 LangGraph `StateGraph` 装配并运行 DSL 图；`graph/dsl.py` 约 2.5k 行；`engine/loop.py` 为旧 OODA 骨架且无生产引用 |
| 图能力 | 暂停帧/续跑、人工审批、录制/回放、子图、断点、取消、静态/动态路由、cron 调度、影子模式、运行恢复 |
| LLM | `litellm`（11 个文件引用，唯一实际调用封装在 `llm/metering.py`）；另有 `model-hub-client`（固定 tag `python-client-v0.3.0`） |
| 浏览器/协议 | Playwright；官方 MCP Python SDK；A2A JSON-RPC；Web/HTTP/Shop 渠道适配器 |
| 存储 | SQLAlchemy 2 + psycopg 3；开发档 SQLite，生产档 PostgreSQL 16 + pgvector；`db/migrations/001..061` 共 61 个有序 SQL，`scripts/ops/apply_migrations.py` 写入 `schema_migrations` |
| 安全 | stdlib `scrypt` 口令哈希；DB 内不透明 session token（不是 JWT）；AES-256-GCM 凭证信封 `enc$v1$<kid>$<iv>$<ct>`；SSRF egress 白名单；DB 只读/SQL 审查 |
| 前端 | React 19 + Vite + TypeScript，独立于后端，保持不动 |
| 测试/交付 | pytest、ruff、mypy；单镜像 + Dockerfile + compose；当前本地自用口径（非生产多副本） |

## 3. 目标架构与选型

| 当前 | 迁移后 | 说明 |
| --- | --- | --- |
| FastAPI + Pydantic | Fastify 5 + Zod + fastify-type-provider-zod | 与 zeus 对齐；用 Zod schema 生成 OpenAPI，保留现有 `/openapi.json` 契约快照作对照 |
| SQLAlchemy + psycopg | `pg` + Kysely（复杂 SQL 直接 raw SQL） | 不引自动改 schema 的 ORM；显式事务与行锁；PG 为权威测试库 |
| `apply_migrations.py` + `db/migrations/*.sql` | **原样保留 SQL 文件与编号**，用 TS 重写等幂运行器 | `schema_migrations` 表名/记录语义保持一致；与 Python 运行器交叉跑同一空库验证 |
| Litellm | 单一 LLM 适配器：优先 `@bayjf/model-kit` + model-hub HTTP；直连时走 OpenAI-compatible HTTP | 保留原 metering 钩子（用量/成本/模型 ID/超时/重试），先做行为对齐测试 |
| LangGraph Python | 优先评估 `@langchain/langgraph` JS；不满足则自研确定性图执行器 | 先做图语义矩阵与 golden trace 对照，禁止“重写一版再说” |
| Playwright Python | Playwright TypeScript SDK | 现有真浏览器验证脚本改为 TS e2e 复用 |
| MCP Python SDK | 官方 TypeScript SDK | 工具清单/鉴权/错误码保持逐字兼容 |
| `cryptography` AES-GCM | `node:crypto` AES-256-GCM | 必须实现同一 `enc$v1$...` 信封；做双向跨语言夹具测试 |
| scrypt / session | `node:crypto.scrypt` + 现有 token 表 | 保留既有口令哈希与已登录会话；做登录验真夹具 |
| pytest / ruff / mypy | Vitest + TypeScript strict + ESLint（或沿用 repo 现有 lint） | API 契约测试用 Fastify `inject`；PG 集成测试用真 PG16 容器 |

**代码落位建议**：新建 `backend-ts/` 与 `src/` 并存；`frontend/` 不动。模块边界镜像现有 `src/atlas/` 包（`api`、`graph`、`storage`、`iam`、`security`、`llm`、`connections`、`channels`、`scheduling`、`recording`、`reflection`、`memory`、`a2a`、`mcp`、`monitoring` 等），避免迁移时顺手重构领域边界。

**进程形态**：V1 保持与现状一致的单服务/单进程（含恢复扫描与调度循环），不借迁移拆分微服务。

## 4. 兼容性硬约束（先钉死，再写代码）

1. **数据库不动**：不重命名表/列、不改迁移编号；新栈只读/写现有 schema。新迁移若确需，必须双栈可跑。
2. **HTTP 契约不动**：路径、方法、状态码、错误信封、分页/筛选参数、SSE 事件名与顺序、CORS 保持一致；先录 Python 的 OpenAPI 与关键响应 fixture，TS 侧逐条比对。
3. **加密/认证兼容**：
   - AES-GCM 信封格式逐字节兼容（Python 加密 → Node 解密；Node 加密 → Python 解密）。
   - scrypt 口令哈希参数兼容（已有 IAM 用户无需重置密码）；session token 表原样使用。
   - 审计主体、RBAC/租户校验、`actor` 语义不得放宽或收紧。
4. **图运行兼容**：同一 graph JSON + 输入 + fake clock + mock 工具，Python 与 TS 产生相同的运行状态、事件序列、节点输出、暂停/恢复与错误码；录制/回放用例作为 golden fixtures。
5. **外部协议兼容**：MCP 工具名/参数/返回结构、A2A JSON-RPC 方法/错误码、渠道 webhook 校验与幂等键保持兼容。
6. **密钥与环境变量**：继续读同一批 `ATLAS_*` 环境变量；不允许切换时要求重新录入凭证。

## 5. 分阶段迁移计划

> 每阶段都是独立可停工的分支交付；阶段未过退出标准不进入下游。所有阶段遵守“不夹带新功能”。

### S0 — 技术验证 spike（1–2 天，先不接流量）

- 在 `backend-ts/` 起 Fastify + Zod + `pg`/Kysely 最小服务；接同一 PG16 与 SQLite 开发档（分别验证）。
- 复刻 `/healthz`、`/metrics`、一个只读接口、一个写接口（含鉴权、错误信封、审计）。
- 用同一口令哈希验真一个既有 IAM 用户；双向验证 `enc$v1$...` 信封。
- 用 Python 运行器与 TS 运行器分别在一个空 PG16 库跑到迁移 061，比较 schema 与 `schema_migrations` 结果。
- 产出：选型结论（Kysely vs raw、SQLite 是否保留）、性能与包体积读数、风险清单。
- **退出标准**：上述兼容性夹具全绿；owner 确认继续 / 暂停。

### S1 — 基础横切层

- 配置与环境变量装载、日志、错误信封、Fastify 插件体系；OpenAPI 自动生成与 Python 快照对照。
- IAM：登录、限流、scrypt 验真、session/token、口令策略；RBAC/租户/actor 解析。
- 存储基座：PG 连接池、事务、Kysely 模型/查询、SQLite 开发档（若 S0 决定保留）；迁移运行器。
- 安全：AES-GCM 信封、SecretProvider、SSRF egress 白名单、SQL 只读审查。
- 审计写入、基础监控（`/metrics`）、健康检查、Dockerfile/compose/CI 骨架（与 Python 服务并行）。
- **退出标准**：鉴权/安全/存储相关既有测试以 HTTP 契约形式在 TS 全绿；错误码、审计与 Python 一致。

### S2 — 编排资产与只读面（低风险先切）

- 图/模板/版本 CRUD 与校验（`graph` 的 DSL 解析、静态校验、导入导出；不先接运行器）。
- Skills、Memory 列表/检索/编辑读写接口；知识库/RAG。
- 只读面：运行历史、监控/告警只读、轨迹/Trace 查询、评估报告、release reports。
- 录制用例 CRUD（不含回放执行）。
- 前端零改动，通过同一域名/端口前缀做读接口双跑对比（TS 只读旁路，不改变主流量）。
- **退出标准**：S2 路由在 OpenAPI 契约对比 0 diff；前端 e2e/typecheck 对 TS 旁路只读接口通过。

### S3 — 连接、渠道与协作面

- Connections/OAuth 连接管理、凭证信封轮换、连接测试；SSRF/egress 行为对照。
- Channels（Web/HTTP/Shop）与外部 webhook/邮件/IM 通道适配器；幂等与重试。
- Cards/协作/留言/协作会话、消息模板。
- A2A 端点与任务台账、MCP stdio/SSE（如有）工具面。
- **退出标准**：连接/渠道契约测试、SSRF 负向用例、A2A/MCP 协议测试全绿；外部回调重复投递幂等与 Python 一致。

### S4 — 审批、调度与运行生命周期

- 人工审批/挂起/恢复、运行取消、暂停帧与恢复扫描器、运行恢复。
- 定时调度（cron、webhook、重试）、反思/进化只读与回写、影子模式、路由/canary。
- SSE 与实时事件流、调试断点/单步、运行态日志。
- **退出标准**：审批/挂起/恢复/超时/取消/崩溃恢复的集成用例与 Python 行为一致；SSE 事件序列 fixture 对比通过。

### S5 — 图运行时（最高风险，最后切）

- 评估并落地 LangGraph JS 或自研确定性执行器：节点/边/条件分支/循环/子图/foreach/变量池/受限来源/重试/超时。
- 将现有 Python golden 图样本与录制回放用例跑成双侧对照：
  - 相同图 + 输入 + 固定时钟 + mock 工具 → 对比 run 状态、事件序列、节点输出、暂停/恢复结果、错误码。
- 接入 LLM 适配器（含 metering、fallback、成本字段）与 Playwright TS 适配器。
- 完成真实 HTTP/浏览器 e2e 回归（docs/135 的 L1 全自动项优先）。
- **退出标准**：图运行时/录制回放/评估用例双侧一致；无 Python 进程参与请求路径。

### S6 — 切流与退场

- 本地切流：先按路径前缀/功能开关把流量切到 TS；观察错误率、延迟、审计与浏览器 e2e；保留 Python 回滚开关一个发布周期。
- 删除 Python 运行路径：Dockerfile、compose backend、Python CI、`pyproject.toml`/`uv.lock`、pytest 工程；保留停用说明。
- 冻结并保留旧迁移文件与 `schema_migrations` 兼容；之后新迁移统一 SQL + TS 运行器。
- **退出标准**：Python 不再出现在构建/运行/CI；回滚演练已验证；文档与 handoff 同步。

## 6. 验证与门禁

1. **契约**：导入 Python `api_surface_snapshot`/`/openapi.json` 生成路径与 schema 清单，TS 每迁一条打勾一条；未迁路由数量作为进度指标（用工具生成，不手抄）。
2. **数据**：所有集成测试跑真 PostgreSQL 16（pgvector）；SQLite 仅限约定用于本地开发的功能，不成为行为差异来源。
3. **跨语言兼容夹具**：口令哈希、AES-GCM 信封、JWT/opaque token（无 JWT 则验 session）、SSE fixture、图运行 fixture、MCP/A2A fixture。
4. **双跑对照**：同请求同数据副本发 Python/TS，比较状态码/响应体（忽略时间戳/随机 ID）/DB 副作用；写接口只允许一侧持写权，禁止双写。
5. **前端与浏览器**：`frontend` build/typecheck + 现有浏览器 e2e（docs/135）；不改前端预期。
6. **安全回归**：SSRF 负向、只读 SQL 拦截、越权/未登录/租户隔离、密钥脱敏、审计主体。
7. **性能底线**：TS 首版不要求快于 Python，但 p95 不得明显退化（建议门槛：关键 API p95 ≤ Python 基线的 1.2 倍，S0 采样后定）。

## 7. 切流与回滚

- **切流单位**：按切片/路由组切，不按单条 SQL 事务切；共享同库时同一时间只有一个服务负责某类写入与后台循环。
- **后台任务**：调度/恢复扫描仅一侧启用（环境变量/功能开关）；切换前先停旧侧循环并确认在跑 run 收敛。
- **回滚**：切流开关拨回 Python 服务；数据库 schema 始终未变，无需反向迁移；TS 只做向后兼容写入。
- **禁止项**：迁移期间不改表结构、不做双写、不切库、不把新功能混进迁移分支。

## 8. 风险清单

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| LangGraph 语义差异（检查点、暂停帧、子图、事件顺序） | 高：核心运行不稳定 | S5 前先做语义矩阵；以录制/回放 golden fixture 为准；保留 Python 运行时作回滚 |
| 图 DSL 4k+ 行加载器移植遗漏 | 高 | 静态校验/错误码/图归一化单测逐项移植；用现有 DSL 样本全量跑对照 |
| AES-GCM / scrypt / session 兼容失败 | 高：用户登录或凭证失效 | 双向跨语言夹具先于业务开发；失败则该切片不切流量 |
| LiteLLM 行为差异（模型路由、重试、成本字段） | 中 | 收敛为单适配器，按现有 metering 字段与错误码写合约测试 |
| SQLite 与 PG 差异 | 中 | 集成测试以 PG 为准；SQLite 仅保留明确支持的功能 |
| 图运行时以外 200+ 路由遗漏 | 中 | OpenAPI 自动生成清单，逐路由打勾；CI 检查未覆盖路由 |
| 单服务本地自用形态被迁移复杂化 | 中 | 保持单进程；不借机拆微服务/换队列；不引入多副本设计 |
| 迁移吞掉既有业务待办 | 中 | 明确非目标；新需求全部拒绝进迁移分支 |

## 9. 待拍板事项

1. **时机**：是否同意排在 Tier 0 第三部分/第四部分之后，或只先做 S0？推荐：先做 S0 不接流量，全量迁移后置。
2. **SQLite 开发档**：迁移期间保留 SQLite 本地档，还是统一到 PG16（compose/OrbStack）？推荐：S0 先保留，S2 后评估只留 PG。
3. **图运行时实现**：优先 `@langchain/langgraph` JS，还是自研确定性执行器？推荐：先做小样本验证，LangGraph JS 能满足事件/暂停语义就不自研。
4. **切流方式**：本地自用允许短暂停机单锥切换，还是坚持双跑灰度？推荐：优先双跑读面 + 写/运行时单侧短停切换，降低双写风险。
5. **是否保留 `engine/loop.py`**：该旧 OODA 循环无生产引用，建议不迁移，文档标注归档；如测试依赖则只迁移被消费部分。

## 10. 验收定义（总）

- [ ] `src/atlas` 相关能力在 TS 服务可完成全量 API 请求；生产运行/CI 不依赖 Python。
- [ ] OpenAPI 路径清单 100% 覆盖；契约对比 0 diff（除明确版本说明外）。
- [ ] 现有图样本 + 录制回放 + 审批/暂停恢复 + 真实浏览器 e2e 全绿。
- [ ] 跨语言加密/鉴权夹具与真 PG16 迁移对照全绿。
- [ ] 回滚演练完成，旧 Python 镜像/分支可一键恢复。
- [ ] 文档、handoff、CI、Docker 镜像完成退场清理。

## 附：与 Tier 0 其他仓库的关系

- 目标栈复用 `zeus`（Fastify + Zod）、`model-hub`（`@bayjf/model-kit`）、其余 TS 仓（Node 24/22、pg）的工程约定；不引入新语言。
- 第三部分接入底座所需的 MCP/A2A/OpenAPI/OTel 契约仍按原计划推进，本迁移不是前置条件。