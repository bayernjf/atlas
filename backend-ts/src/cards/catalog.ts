export interface CardCatalogEntry {
  id: string;
  name: string;
  channels: string[];
  sections: Array<Record<string, unknown>>;
  actions: Array<Record<string, unknown>>;
  fallback: Record<string, unknown>;
}

export const CARDS: CardCatalogEntry[] = [
  {
    id: 'refund-approval',
    name: '退款审批卡片',
    channels: ['web', 'im', 'email'],
    sections: [
      {
        type: 'fields',
        bindings: [
          { label: '订单号', value: '{{trigger-1.context.payload.order_id}}' },
          { label: '退款金额', value: '{{trigger-1.context.payload.amount}}' },
          { label: '退款原因', value: '{{trigger-1.context.payload.reason}}' },
          { label: 'AI 建议', value: '{{ai_decision-1.decision.reason}}' },
          { label: '审批限额', value: '{{global.approval_limit}}' },
        ],
      },
      {
        type: 'textarea',
        name: 'comment',
        label: '审批意见',
        required: false,
        default: '',
      },
    ],
    actions: [
      {
        id: 'approve',
        label: '同意退款',
        style: 'primary',
        output: { decision: 'approved', comment: '{{form.comment}}' },
        channels: null,
      },
      {
        id: 'reject',
        label: '拒绝退款',
        style: 'danger',
        output: { decision: 'rejected', comment: '{{form.comment}}' },
        channels: null,
      },
    ],
    fallback: {
      im: { detailUrl: '/approvals/{token}' },
      email: { timeoutHint: true },
    },
  },
];

export function listCards(): CardCatalogEntry[] {
  return CARDS.map((card) => JSON.parse(JSON.stringify(card)) as CardCatalogEntry);
}
