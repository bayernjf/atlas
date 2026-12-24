"""Emit normalized Python golden traces for the TS runtime regression test."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "src"))

from atlas.graph.dsl import parse_graph
from atlas.graph.loader import build_demo_registry, run_graph
from atlas.harness.base import Permission
from atlas.llm.decision import RuleBasedDecisionClient
from atlas.shop.adapter import ShopHarnessAdapter
from atlas.shop.service import DemoShopService


def fresh_registry():
    service = DemoShopService()
    registry = build_demo_registry()
    registry.unregister("shop")
    registry.register(ShopHarnessAdapter(
        service=service,
        granted_permissions={Permission.READ, Permission.WRITE, Permission.FINANCIAL},
    ))
    return registry


def refund_graph():
    return parse_graph({
        "version": 1,
        "variables": [{"name": "approval_limit", "type": "number", "value": "500", "scope": "global"}],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "新退款申请",
             "config": {"triggerType": "webhook", "webhookUrl": "/hooks/refund"}},
            {"id": "ai_decision-1", "type": "ai_decision", "name": "退款决策",
             "config": {"promptTemplate": "退款 {{trigger-1.context.payload.reason}} 金额 {{trigger-1.context.payload.amount}}"}},
            {"id": "tool_call-1", "type": "tool_call", "name": "执行处理",
             "config": {"tool": "shop/process_refund"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger-1", "target": "ai_decision-1"},
            {"id": "e2", "source": "ai_decision-1", "target": "tool_call-1"},
        ],
    })


def condition_graph():
    return parse_graph({
        "version": 1,
        "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "新退款申请",
             "config": {"triggerType": "webhook", "webhookUrl": "/hooks/refund"}},
            {"id": "condition-1", "type": "condition", "name": "金额路由",
             "config": {
                 "branches": [{"label": "大额", "expression": "{{trigger-1.context.payload.amount}} > 1000", "target": "tool-human"}],
                 "defaultTarget": "tool-auto",
             }},
            {"id": "tool-human", "type": "tool_call", "name": "转人工审批",
             "config": {"tool": "shop/request_human_approval"}},
            {"id": "tool-auto", "type": "tool_call", "name": "自动退款",
             "config": {"tool": "shop/execute_refund"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger-1", "target": "condition-1"},
            {"id": "e2", "source": "condition-1", "target": "tool-human"},
            {"id": "e3", "source": "condition-1", "target": "tool-auto"},
        ],
    })


def normalize(result, events):
    outputs = result["outputs"]
    out = {}
    if "ai_decision-1" in outputs:
        out["ai_action"] = outputs["ai_decision-1"]["decision"]["action"]
    if "condition-1" in outputs:
        cond = outputs["condition-1"]
        out["branch"] = cond["branch"]
        out["cond_errors"] = cond.get("expression_errors", [])
        out["cond_error_codes"] = cond.get("expressionErrorCodes", [])
        out["cond_error_params"] = cond.get("expressionErrorParams", [])
    for node_id in ("tool_call-1", "tool-human", "tool-auto"):
        if node_id in outputs:
            out[node_id] = {
                "action_status": outputs[node_id].get("action_status"),
                "result": outputs[node_id].get("result"),
            }
    return {
        "status": result["status"],
        "starts": [e["node_id"] for e in events if e["type"] == "node_start"],
        "ends": [e["node_id"] for e in events if e["type"] == "node_end"],
        "outputs": out,
    }


CASES = [
    ("refund_auto", refund_graph, {"order_id": "12345", "reason": "商品破损", "amount": 299}, True),
    ("refund_human", refund_graph, {"order_id": "12346", "reason": "不想要了", "amount": 5000}, True),
    ("cond_large", condition_graph, {"order_id": "12346", "amount": 1500}, False),
    ("cond_small", condition_graph, {"order_id": "12347", "amount": 800}, False),
    ("cond_missing", condition_graph, {"order_id": "12348"}, False),
]

traces = {}
for name, graph_factory, inputs, needs_decision in CASES:
    events = []
    kwargs = {"decision_client": RuleBasedDecisionClient()} if needs_decision else {}
    result = run_graph(
        graph_factory(), inputs=inputs, registry=fresh_registry(), emit=events.append, **kwargs,
    )
    traces[name] = normalize(result, events)

print(json.dumps(traces, ensure_ascii=False, sort_keys=True))
