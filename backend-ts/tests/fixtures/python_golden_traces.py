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
from atlas.memory.items import MemoryStore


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


def normalize_output(value):
    if not isinstance(value, dict):
        return value
    normalized = dict(value)
    token = normalized.get("token")
    if isinstance(token, str) and len(token) == 32:
        normalized["token"] = "<token>"
    if normalized.get("params_rendered") == "":
        normalized.pop("params_rendered", None)
    return normalized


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
    for node_id, value in outputs.items():
        if node_id == "trigger-1":
            continue
        out[node_id] = normalize_output(value)
    node_events = [e for e in events if e["type"] in ("node_start", "node_end")]
    for node_id, value in outputs.items():
        if isinstance(value, dict) and value.get("mode") == "parallel":
            bounds = [i for i, e in enumerate(node_events)
                      if e.get("node_id") == node_id and e["type"] == "node_end"]
            if len(bounds) >= 2:
                left, right = bounds[0], bounds[-1]
                node_events[left + 1:right] = sorted(
                    node_events[left + 1:right],
                    key=lambda e: (str(e.get("node_id")), 0 if e["type"] == "node_start" else 1),
                )
    return {
        "status": result["status"],
        "starts": [e["node_id"] for e in node_events if e["type"] == "node_start"],
        "ends": [e["node_id"] for e in node_events if e["type"] == "node_end"],
        "event_paths": [
            {"type": e["type"], "node": e.get("node_id"), "subgraphPath": e.get("subgraphPath", [])}
            for e in node_events
        ],
        "outputs": out,
    }



def while_graph(max_iterations=10, continue_expression="{{loop-1.index}} < 3"):
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "t", "config": {"triggerType": "manual"}},
            {"id": "loop-1", "type": "loop", "name": "重试循环", "config": {
                "mode": "while", "continueExpression": continue_expression,
                "maxIterations": max_iterations, "bodyTarget": "tool-body", "exitTarget": "tool-exit"}},
            {"id": "tool-body", "type": "tool_call", "name": "循环体", "config": {"tool": "body-op"}},
            {"id": "tool-exit", "type": "tool_call", "name": "退出", "config": {"tool": "exit-op"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger-1", "target": "loop-1"},
            {"id": "e2", "source": "loop-1", "target": "tool-body"},
            {"id": "e3", "source": "tool-body", "target": "loop-1"},
            {"id": "e4", "source": "loop-1", "target": "tool-exit"},
        ],
    })


def foreach_graph():
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "t", "config": {"triggerType": "manual"}},
            {"id": "loop-1", "type": "loop", "name": "遍历循环", "config": {
                "mode": "foreach", "itemsExpression": "{{trigger-1.context.payload.items}}",
                "bodyTarget": "tool-body", "exitTarget": "tool-exit", "collectTarget": "tool-body"}},
            {"id": "tool-body", "type": "tool_call", "name": "循环体", "config": {
                "tool": "body-op", "params": "item={{loop-1.item}}&index={{loop-1.index}}"}},
            {"id": "tool-exit", "type": "tool_call", "name": "退出", "config": {"tool": "exit-op"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger-1", "target": "loop-1"},
            {"id": "e2", "source": "loop-1", "target": "tool-body"},
            {"id": "e3", "source": "tool-body", "target": "loop-1"},
            {"id": "e4", "source": "loop-1", "target": "tool-exit"},
        ],
    })


def parallel_graph():
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "t", "config": {"triggerType": "manual"}},
            {"id": "parallel-1", "type": "parallel", "name": "并行", "config": {
                "joinStrategy": "all_success",
                "branches": [{"label": "短支", "target": "tool-a"}, {"label": "长支", "target": "tool-b"}],
                "joinTarget": "tool-join"}},
            {"id": "tool-a", "type": "tool_call", "name": "A", "config": {"tool": "op-a"}},
            {"id": "tool-b", "type": "tool_call", "name": "B", "config": {"tool": "op-b"}},
            {"id": "tool-mid", "type": "tool_call", "name": "长支中段", "config": {"tool": "op-mid"}},
            {"id": "tool-join", "type": "tool_call", "name": "汇聚", "config": {"tool": "op-join", "params": "状态={{parallel-1.status}}"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger-1", "target": "parallel-1"},
            {"id": "e2", "source": "parallel-1", "target": "tool-a"},
            {"id": "e3", "source": "parallel-1", "target": "tool-b"},
            {"id": "e4", "source": "tool-a", "target": "tool-join"},
            {"id": "e5", "source": "tool-b", "target": "tool-mid"},
            {"id": "e6", "source": "tool-mid", "target": "tool-join"},
        ],
    })


def human_graph():
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "t", "config": {"triggerType": "webhook", "webhookUrl": "/hooks/refund"}},
            {"id": "human-1", "type": "human_approval", "name": "人工审批", "config": {
                "summary": "订单 {{trigger-1.context.payload.order_id}} 退款审批", "approver": "客服主管",
                "timeoutSeconds": 300, "onTimeout": "reject",
                "approvedTarget": "tool-approve", "rejectedTarget": "tool-reject"}},
            {"id": "tool-approve", "type": "tool_call", "name": "通过侧", "config": {"tool": "op-approve"}},
            {"id": "tool-reject", "type": "tool_call", "name": "拒绝侧", "config": {"tool": "op-reject"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger-1", "target": "human-1"},
            {"id": "e2", "source": "human-1", "target": "tool-approve"},
            {"id": "e3", "source": "human-1", "target": "tool-reject"},
        ],
    })


def wait_graph():
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "t", "config": {"triggerType": "manual"}},
            {"id": "wait-1", "type": "wait", "name": "等待事件", "config": {
                "waitType": "event", "eventKey": "evt", "timeoutSeconds": 30}},
            {"id": "tool-after", "type": "tool_call", "name": "后继", "config": {"tool": "op-after"}},
        ],
        "edges": [
            {"id": "e1", "source": "trigger-1", "target": "wait-1"},
            {"id": "e2", "source": "wait-1", "target": "tool-after"},
        ],
    })


def state_graph():
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "t", "config": {"triggerType": "manual"}},
            {"id": "sm", "type": "state_machine", "name": "sm", "config": {
                "objectRef": "order-1", "event": "start", "states": ["pending", "active", "closed"],
                "initial": "pending", "store": "memory",
                "transitions": [{"event": "start", "from": "pending", "to": "active"}]}},
        ],
        "edges": [{"id": "e1", "source": "trigger-1", "target": "sm"}],
    })



def subgraph_child_graph():
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "trigger-1", "type": "trigger", "name": "ct", "config": {"triggerType": "manual"}},
            {"id": "tool-1", "type": "tool_call", "name": "ctool", "config": {
                "tool": "child-op", "params": "v={{trigger-1.context.payload.in}}"}},
        ],
        "edges": [{"id": "ce1", "source": "trigger-1", "target": "tool-1"}],
    })


def subgraph_parent_graph():
    return parse_graph({
        "version": 1, "variables": [],
        "nodes": [
            {"id": "p-trigger", "type": "trigger", "name": "pt", "config": {"triggerType": "manual"}},
            {"id": "subgraph-1", "type": "subgraph", "name": "子流程", "config": {
                "graphId": "g-child", "inputs": {"in": "{{p-trigger.context.payload.x}}"}}},
            {"id": "tool-after", "type": "tool_call", "name": "后继", "config": {
                "tool": "after-op", "params": "out={{subgraph-1.outputs.tool-1.params_rendered}}"}},
        ],
        "edges": [
            {"id": "pe1", "source": "p-trigger", "target": "subgraph-1"},
            {"id": "pe2", "source": "subgraph-1", "target": "tool-after"},
        ],
    })


CASES = [
    ("refund_auto", refund_graph, {"order_id": "12345", "reason": "商品破损", "amount": 299}, True),
    ("refund_human", refund_graph, {"order_id": "12346", "reason": "不想要了", "amount": 5000}, True),
    ("cond_large", condition_graph, {"order_id": "12346", "amount": 1500}, False),
    ("cond_small", condition_graph, {"order_id": "12347", "amount": 800}, False),
    ("cond_missing", condition_graph, {"order_id": "12348"}, False),
    ("while_loop", lambda: while_graph(), {}, False),
    ("while_max", lambda: while_graph(2, "{{loop-1.index}} < 99"), {}, False),
    ("foreach", foreach_graph, {"items": [10, 20, 30]}, False),
    ("foreach_empty", foreach_graph, {"items": []}, False),
    ("foreach_too_large", foreach_graph, {"items": list(range(101))}, False),
    ("parallel", parallel_graph, {}, False),
    ("human_approved", human_graph, {"order_id": "12345", "approvals": {"human-1": "approved"}}, False),
    ("human_rejected", human_graph, {"order_id": "12345", "approvals": {"human-1": "rejected"}}, False),
    ("wait_preset", wait_graph, {"waitEvents": {"wait-1": {"ok": True}}}, False),
    ("state_machine", state_graph, {}, False),
    ("subgraph_success", subgraph_parent_graph, {"x": "abc"}, False),
]

traces = {}
for name, graph_factory, inputs, needs_decision in CASES:
    events = []
    kwargs = {"decision_client": RuleBasedDecisionClient()} if needs_decision else {}
    if name.startswith("state_machine"):
        kwargs["memory_repo"] = MemoryStore()
    if name.startswith("subgraph"):
        child_graph = subgraph_child_graph()
        kwargs["graph_resolver"] = lambda ref, child=child_graph: child if ref == "g-child" else None
    result = run_graph(
        graph_factory(), inputs=inputs, registry=fresh_registry(), emit=events.append, **kwargs,
    )
    traces[name] = normalize(result, events)

print(json.dumps(traces, ensure_ascii=False, sort_keys=True))
