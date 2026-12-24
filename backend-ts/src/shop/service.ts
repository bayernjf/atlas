export class ShopError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = 'ShopError';
  }
}

export interface RefundOrder {
  order_id: string;
  reason: string;
  amount: number;
  status: string;
  history: string[];
}

function seedOrders(): RefundOrder[] {
  return [
    { order_id: '12345', reason: '商品破损', amount: 299, status: 'pending', history: [] },
    { order_id: '12346', reason: '不想要了', amount: 5000, status: 'pending', history: [] },
    { order_id: '12347', reason: '商品有质量瑕疵', amount: 128, status: 'pending', history: [] },
    { order_id: '12348', reason: '商家错发商品', amount: 460, status: 'pending', history: [] },
    { order_id: '12349', reason: '尺寸不合适', amount: 899, status: 'pending', history: [] },
  ];
}

let orders = seedOrders();

export function resetDemoShop(): void {
  orders = seedOrders();
}

function getOrder(orderId: string): RefundOrder {
  const found = orders.find((order) => order.order_id === orderId);
  if (!found) throw new ShopError('ORDER_NOT_FOUND', `订单不存在：${orderId}`);
  return found;
}

export function shopListPendingRefunds(): Array<Record<string, unknown>> {
  return orders.filter((order) => order.status === 'pending')
    .map((order) => ({ order_id: order.order_id, reason: order.reason, amount: order.amount }));
}

export function shopExecuteRefund(orderId: unknown, note = ''): Record<string, unknown> {
  if (typeof orderId !== 'string' || !orderId) throw new ShopError('MISSING_PARAMETER', '缺少 order_id');
  const order = getOrder(orderId);
  order.status = 'refunded';
  order.history.push(`自动退款：${note}`);
  return { order_id: order.order_id, status: order.status };
}

export function shopRequestHumanApproval(orderId: unknown, note = ''): Record<string, unknown> {
  if (typeof orderId !== 'string' || !orderId) throw new ShopError('MISSING_PARAMETER', '缺少 order_id');
  const order = getOrder(orderId);
  order.status = 'human_review';
  order.history.push(`转人工审批：${note}`);
  return { order_id: order.order_id, status: order.status };
}

export function shopRejectRefund(orderId: unknown, note = ''): Record<string, unknown> {
  if (typeof orderId !== 'string' || !orderId) throw new ShopError('MISSING_PARAMETER', '缺少 order_id');
  const order = getOrder(orderId);
  order.status = 'rejected';
  order.history.push(`人工拒绝退款：${note}`);
  return { order_id: order.order_id, status: order.status };
}
