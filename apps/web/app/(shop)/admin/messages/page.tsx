import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ActionButton } from '@/components/form';
import { Badge, Empty, PageHeader, Pager, Table, num, statusTone } from '@/components/ui';
import { formatDateTime } from '@/lib/format';
import { api, currentUser, qs } from '@/lib/server-api';
import type { OutboxEvent, Page } from '@/lib/types';

export const metadata: Metadata = { title: 'Order e-mails (admin)', robots: { index: false } };

const TOPICS: Record<string, string> = {
  'order.placed': 'Order received',
  'order.paid': 'Order paid',
  'order.cancelled': 'Order cancelled',
  'order.fulfilled': 'Order fulfilled',
  'payment.refund-required': 'Refund announced',
  'payment.refunded': 'Refund made',
};

const STATUSES: Record<OutboxEvent['status'], string> = {
  pending: 'Waiting',
  sending: 'Sending',
  sent: 'Sent',
  skipped: 'Not sent',
  uncertain: 'Uncertain',
  failed: 'Failed',
  dismissed: 'Closed',
};

export default async function AdminMessagesPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; offset?: string }>;
}) {
  if ((await currentUser())?.role !== 'admin') redirect('/admin/products');
  const sp = await searchParams;
  const status = sp.status ?? 'attention';
  const data = await api<Page<OutboxEvent>>(
    `/outbox-events${qs({ status: status === 'all' ? '' : status, offset: num(sp.offset), limit: 25 })}`,
  );
  return (
    <>
      <PageHeader
        title="Order e-mails"
        subtitle="Each step of an order sends the customer one e-mail. The ones that stopped wait here for you."
      />
      <form className="no-print mb-4 flex items-end gap-2" method="get">
        <label className="text-sm">
          <span className="mb-1 block text-xs text-muted">Show</span>
          <select className="input" name="status" defaultValue={status}>
            <option value="attention">Waiting for you</option>
            <option value="all">All</option>
            {Object.entries(STATUSES).map(([value, text]) => (
              <option key={value} value={value}>
                {text}
              </option>
            ))}
          </select>
        </label>
        <button className="btn btn-primary">Filter</button>
      </form>
      {data.items.length === 0 ? (
        <Empty>
          {status === 'attention' ? 'No e-mail is waiting for you.' : 'No e-mails here.'}
        </Empty>
      ) : (
        <Table head={['E-mail', 'Order', 'Recorded', 'Status', 'Reason', '']}>
          {data.items.map((e) => (
            <tr key={e.id} className="align-top hover:bg-surface">
              <td className="td font-medium">{TOPICS[e.topic] ?? e.topic}</td>
              <td className="td">
                {e.orderId && e.orderNumber ? (
                  <Link className="hover:underline" href={`/orders/${e.orderId}`}>
                    {e.orderNumber}
                  </Link>
                ) : (
                  '–'
                )}
              </td>
              <td className="td">{formatDateTime(e.createdAt)}</td>
              <td className="td">
                <Badge tone={statusTone(e.status)}>{STATUSES[e.status]}</Badge>
              </td>
              <td className="td max-w-72 text-sm whitespace-normal text-muted">{e.lastError}</td>
              <td className="td text-right">
                {e.status === 'failed' || e.status === 'uncertain' ? (
                  <span className="inline-flex gap-2">
                    <ActionButton
                      primary
                      label="Send again"
                      path={`/outbox-events/${e.id}/retry`}
                      confirm={
                        e.status === 'uncertain'
                          ? 'The customer may already have this e-mail. Send it again?'
                          : undefined
                      }
                    />
                    <ActionButton
                      label="Close"
                      path={`/outbox-events/${e.id}/dismiss`}
                      confirm="Close this without sending the e-mail?"
                    />
                  </span>
                ) : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <Pager page={data.page} path="/admin/messages" params={{ status }} />
    </>
  );
}
