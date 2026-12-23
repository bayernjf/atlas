const KIND_BY_TYPE: Record<string, string> = {
  trigger: 'entry', ai_decision: 'decision', intent_recognition: 'decision', info_extraction: 'decision',
  content_generation: 'decision', condition: 'branch', human_approval: 'approval', wait: 'wait',
  tool_call: 'action', loop: 'control', parallel: 'control', subgraph: 'control', state_machine: 'control',
};
const LABELS: Record<'zh' | 'en', Record<string, string>> = {
  zh: {
    title: '操作指引', case: '用例', source_recorded: '依据一次真实运行整理',
    source_graph: '依据流程结构整理（该用例没有运行产出）', inputs_head: '入参',
    inputs_none: '该流程未声明入参', steps_head: '步骤', linear: '线性流程，无分支',
    branch_prefix: '若', default_branch: '否则', then: '→ 转到步骤', next: '→ 接续步骤',
    end: '流程结束', output_prefix: '这一步实际产出',
  },
  en: {
    title: 'Operation guide', case: 'Case', source_recorded: 'Derived from a recorded run',
    source_graph: 'Derived from the flow structure (this case has no recorded outputs)', inputs_head: 'Inputs',
    inputs_none: 'This flow declares no inputs', steps_head: 'Steps', linear: 'Linear flow, no branching',
    branch_prefix: 'If', default_branch: 'Otherwise', then: '→ go to step', next: '→ continue to step',
    end: 'End of flow', output_prefix: 'Recorded output',
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function inputsDeclaration(inputsRaw: unknown): Array<{ key: string; type: string }> {
  const inputs = isRecord(inputsRaw) ? inputsRaw : {};
  return Object.entries(inputs).map(([key, value]) => {
    let type: string;
    if (typeof value === 'boolean') type = 'boolean';
    else if (typeof value === 'number' && Number.isInteger(value)) type = 'integer';
    else if (typeof value === 'number') type = 'number';
    else if (value === null) type = 'null';
    else type = 'string';
    return { key, type };
  });
}

function outputSummary(outputs: Record<string, unknown>, nodeId: string): string {
  const output = outputs[nodeId];
  if (!output) return '';
  let rendered: string;
  try {
    rendered = JSON.stringify(output, Object.keys(isRecord(output) ? output : {}).sort());
    if (!rendered) rendered = String(output);
  } catch { rendered = String(output); }
  rendered = rendered.replace(/\n/g, ' ').trim();
  return Array.from(rendered).length > 160 ? `${Array.from(rendered).slice(0, 160).join('')}…` : rendered;
}

export function renderGuide(caseData: { id: string; name: string; graph: unknown; inputs: unknown; steps: unknown }, lang = 'zh'): Record<string, unknown> {
  const labels = lang === 'en' ? LABELS.en : LABELS.zh;
  const resolvedLang = lang === 'en' ? 'en' : 'zh';
  const graph = isRecord(caseData.graph) ? caseData.graph : {};
  const steps = Array.isArray(caseData.steps) ? caseData.steps : [];
  const outputsByNode: Record<string, unknown> = {};
  for (const step of steps) if (isRecord(step) && typeof step.node_id === 'string') outputsByNode[step.node_id] = step.output;
  const nodesRaw = Array.isArray(graph.nodes) ? graph.nodes : [];
  const orderedIds: string[] = [];
  const byId: Record<string, Record<string, unknown>> = {};
  for (const node of nodesRaw) {
    if (!isRecord(node) || !node.id) continue;
    const id = String(node.id);
    orderedIds.push(id); byId[id] = node;
  }
  const edges = Array.isArray(graph.edges) ? graph.edges : [];
  const successors = (id: string): string[] => edges
    .filter((e) => isRecord(e) && String(e.source) === id && e.target).map((e) => String(e.target));
  const branchesOf = (node: Record<string, unknown>): Array<Record<string, string>> => {
    const config = isRecord(node.config) ? node.config : {};
    const rows: Array<Record<string, string>> = [];
    const branches = Array.isArray(config.branches) ? config.branches : [];
    for (const branch of branches) {
      if (!isRecord(branch)) continue;
      const label = String(branch.label ?? ''); const expression = String(branch.expression ?? '');
      rows.push({ when: expression || label, label, next: String(branch.target ?? '') });
    }
    if (config.defaultTarget) rows.push({ when: '', label: 'default', next: String(config.defaultTarget) });
    return rows;
  };
  const start = orderedIds.find((id) => byId[id]!.type === 'trigger') ?? orderedIds[0];
  const outline: Array<Record<string, unknown>> = [];
  const orderOf: Record<string, number> = {};
  if (start) {
    const queue: string[] = [start]; const visited = new Set<string>();
    while (queue.length) {
      const nodeId = queue.shift()!;
      if (visited.has(nodeId) || !byId[nodeId]) continue;
      visited.add(nodeId);
      const node = byId[nodeId]!;
      const nodeType = String(node.type ?? '');
      const entry: Record<string, unknown> = {
        nodeId, title: String(node.name ?? nodeId), kind: KIND_BY_TYPE[nodeType] ?? 'action',
        nodeType: nodeType || 'action', branches: [], next: [],
        output: outputSummary(outputsByNode, nodeId),
      };
      let targets: string[] = [];
      if (nodeType === 'condition') {
        for (const branch of branchesOf(node)) {
          (entry.branches as Array<Record<string, string>>).push({ ...branch });
          targets.push(String(branch.next ?? ''));
        }
      } else targets = successors(nodeId);
      entry.next = targets.filter((target) => target in byId);
      for (const target of entry.next as string[]) if (!visited.has(target)) queue.push(target);
      orderOf[nodeId] = outline.length + 1;
      outline.push(entry);
    }
    for (const entry of outline) {
      for (const branch of entry.branches as Array<Record<string, unknown>>) {
        branch.nextOrder = orderOf[String(branch.next)] ?? null;
      }
      entry.nextOrders = (entry.next as string[]).map((target) => orderOf[target] ?? null);
    }
  }
  const inputs = inputsDeclaration(caseData.inputs);
  const hasOutputs = outline.some((entry) => Boolean(entry.output));
  const lines: string[] = [
    `# ${labels.title} — ${caseData.name}`, '', `${labels.case}: \`${caseData.id}\``, '',
    hasOutputs ? labels.source_recorded! : labels.source_graph!, '', `## ${labels.inputs_head}`, '',
  ];
  if (inputs.length) {
    lines.push('| key | type |', '| --- | --- |');
    for (const row of inputs) lines.push(`| \`${row.key}\` | ${row.type} |`);
  } else lines.push(labels.inputs_none!);
  lines.push('', `## ${labels.steps_head}`, '');
  if (!outline.some((entry) => (entry.branches as unknown[]).length)) lines.push(`> ${labels.linear}`, '');
  outline.forEach((entry, index) => {
    lines.push(`${index + 1}. **${String(entry.title)}** · \`${String(entry.kind)}\``);
    const branches = entry.branches as Array<Record<string, unknown>>;
    if (branches.length) {
      for (const branch of branches) {
        const arrow = branch.nextOrder ? ` ${labels.then} ${String(branch.nextOrder)}` : '';
        if (branch.when && branch.label === 'default') lines.push(`   - ${labels.default_branch}${arrow}`);
        else if (branch.when) lines.push(`   - ${labels.branch_prefix} \`${String(branch.when)}\`${arrow}`);
        else lines.push(`   - ${labels.default_branch}${arrow}`);
      }
    } else if ((entry.next as string[]).length) {
      const arrows = (entry.nextOrders as Array<number | null>).filter(Boolean).map((order) => `${labels.next} ${String(order)}`).join('、');
      lines.push(arrows ? `   - ${arrows}` : `   - ${labels.end}`);
    } else lines.push(`   - ${labels.end}`);
    if (entry.output) lines.push(`   - ${labels.output_prefix}: \`${String(entry.output)}\``);
  });
  return { lang: resolvedLang, markdown: lines.join('\n'), outline, inputs, fromRecordedPath: hasOutputs, caseId: caseData.id };
}
