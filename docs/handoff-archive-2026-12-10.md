# handoff 归档（2026-12-10，日常滚出）

> **归档规则**：[docs/00 §治理规则 5](00-文档索引与治理.md)——主 handoff 只保留「当前状态＋活跃任务＋最近 5 个变更」；**原文逐字、零删除、零改写、编号不改**。
> **触发**：2026-12-10 `tests/test_handoff_integrity.py::test_recently_shipped_keeps_at_most_five` 实测「Recently shipped」有 6 条（门是 ≤5），清 A-14 CI 常红时一并把最旧两条滚出。

## 一、Recently shipped 滚出（2 条）

✅ **打包 AN＝记忆提炼认租户 BYOK＋状态机输出契约对齐＋给「三张节点输出表」立对拍（2026-10-11，承接用户「按你建议的来」；docs/13 U1357–U1366；docs/14 D64 闭合＋D66 新登；后端 2680／179／0、前端 990／2＋oxlint 0/0＋build；未 push）** **AN①**：AK 记的「BYOK 要改是 harness 级契约」复查后是高估——`build_runtime_registry` 本就按租户克隆，缺的只是没递身份下去；修法三处（`TenantServices.tenant_id`→克隆注入→`_auto_extract` 透传），零契约零迁移，优先级 BYOK>内置>env 与其余四消费点对齐，产出加 `model` 字段报出实际用的哪个模型。**U1358 是这条线唯一哨兵**（断装配层，摘掉透传只有它红）。**AN②**：state_machine 前端 schema 声明的四个键后端根本不产出、两侧引用白名单又都没这个类型（＝完全不校验），以后端八键为权威改齐三处、深层仍拒；新增「声明 `x-outputSchema` ↔ 投影 `scope.ts`」逐字段守护，**上线即量出 condition/wait/loop 三类同族漂移**（声明是放行根的超集）→ 不顺手改、登记 **D66** 并在守护排除表逐条点名带理由＋元用例断「排除项恰好 5 条」。
✅ **打包 AK 真机验证批＝把四切片跑上真进程＋真模型＋真浏览器，抓到三处"代码绿了但产品没通"并修（2026-10-11；docs/122 §6.1；docs/13 补 U1332c＋两条引用白名单例；docs/14 新增 D65；后端 2671／179／0、memory PG 集成 13／0、前端 980/2＋oxlint 0/0＋build；未 push）** ① 记忆注入此前**只有后端**——`PropertyPanel` 的 AI 决策面板是手写四字段、`memoryInjection` 零控件也没有 JSON 逃生口，运营只能改图 JSON；现加 Switch＋query/topK/minScore 三控件（两档文案进 `EDITOR_B_KEYS`），真浏览器实测面板拨的 `topK=3` 一路存进图、跑进真模型、运行记录 `memory_injected.count=3`。② `memory_injected` 此前**下游不可引用**（运行期 L2 白名单只放行 `decision`/`prompt_rendered`，引用即 `REF_AI_PATH_NOT_FOUND`），现前后端同构放行根＋一层子键，实测下游短信正文「本单参考了 1 条记忆」。③ **"重跑幂等"被真依赖证伪**——假 litellm 每次返回同一串字所以绿，真模型两次措辞不同、实测同段文本 3 条→6 条；改 `is_idempotent=False`＋四处文档订正＋`test_u1332c` 钉住漂移，**语义近似去重不顺手做**（阈值选错＝静默吃掉一条真实偏好，比多存一条难查）＝D65。方法账：两处假绿来自探针取错形状（`outputs[node_id]` 不是 `outputs[*].output`；发现面是 `/api/adapters`），已记 docs/122 §6.1。
