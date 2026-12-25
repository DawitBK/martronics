import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { ActionButton, ReasonButton } from '@/components/form';
import { Badge, Empty, PageHeader, Pager, Table, num, statusTone } from '@/components/ui';
import { formatDateTime, formatMoney } from '@/lib/format';
import { api, currentUser, qs } from '@/lib/server-api';
import type { Page, Refund } from '@/lib/types';

export const metadata: Metadata = { title: 'Refunds (admin)', robots: { index: false } };

const REASONS: Record<Refund['reason'], string> = {
  'order-cancelled': 'Paid after the order was cancelled',
  'paid-twice': 'Paid a second time',
  'amount-mismatch': 'Not the amount of the order',
};

const STATUSES: Record<Refund['status'], string> = {
  requested: 'Waiting for you',
  processing: 'With the provider',
  succeeded: 'Refunded',
  failed: 'Not done',
};

export default async function AdminRefundsPage({
  searchParams,
}: {
  searchParams: Promise<{ status?: string; offset?: string }>;
}) {
  if ((await currentUser())?.role !== 'admin') redirect('/admin/products');
  const sp = await searchParams;
  const data = await api<Page<Refund>>(
    `/refunds${qs({ status: sp.status, offset: num(sp.offset), limit: 25 })}`,
  );
  return (
    <>
      <PageHeader
        title="Refunds"
        subtitle="Money that arrived for an order that could not take it. It goes back when you approve it."
      />
      <form className="no-print mb-4 flex items-end gap-2" method="get">
        <label className="text-sm">
          <span className="mb-1 block text-xs text-muted">Status</span>
          <select className="input" name="status" defaultValue={sp.status ?? ''}>
            <option value="">All</option>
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
        <Empty>No refunds.</Empty>
      ) : (
        <Table head={['Order', 'Requested', 'Why', 'Status', '>Amount', '']}>
          {data.items.map((r) => (
            <tr key={r.id} className="align-top hover:bg-surface">
              <td className="td font-medium">
                <Link className="hover:underline" href={`/orders/${r.orderId}`}>
                  {r.orderNumber}
                </Link>
              </td>
              <td className="td">{formatDateTime(r.createdAt)}</td>
              <td className="td">{REASONS[r.reason]}</td>
              <td className="td">
                <Badge tone={statusTone(r.status)}>{STATUSES[r.status]}</Badge>
                {r.failure ? (
                  <div className="mt-1 max-w-64 text-xs whitespace-normal text-muted">
                    {r.failure}
                  </div>
                ) : null}
              </td>
              <td className="td text-right tabular-nums">
                {formatMoney(r.amountMinor, r.currency)}
              </td>
              <td className="td text-right">
                {r.status === 'succeeded' ? null : (
                  <span className="inline-flex flex-wrap justify-end gap-2">
                    {r.status === 'processing' ? (
                      <ReasonButton
                        label="It was not refunded"
                        title={`${r.orderNumber}: the provider did not refund it`}
                        path={`/refunds/${r.id}/resolve`}
                        field="note"
                        extra={{ refunded: false }}
                      />
                    ) : (
                      <ActionButton
                        primary
                        label="Approve refund"
                        path={`/refunds/${r.id}/approve`}
                        confirm={`Send ${formatMoney(r.amountMinor, r.currency)} back to the customer of ${r.orderNumber}?`}
                      />
                    )}
                    <ReasonButton
                      label="Refunded by hand"
                      title={`${r.orderNumber}: the money already went back`}
                      path={`/refunds/${r.id}/resolve`}
                      field="note"
                      extra={{ refunded: true }}
                    />
                  </span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <Pager page={data.page} path="/admin/refunds" params={{ status: sp.status }} />
    </>
  );
}
