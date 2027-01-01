'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { Notice } from '@/components/ui';
import { call } from '@/lib/client-api';
import type { Payment } from '@/lib/types';

const PAUSE_MS = 3_000;
const TRIES = 20;

/**
 * Shown while a payment is open. It asks the shop, which asks the payment provider, until there is an
 * answer, then shows the order again. After a minute it stops: the shop keeps looking on its own.
 */
export function PaymentCheck({ orderId, returned }: { orderId: string; returned: boolean }) {
  const router = useRouter();
  const [looking, setLooking] = useState(true);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gone = false;
    let tries = 0;
    const look = async () => {
      const result = await call<Payment[]>('POST', `/orders/${orderId}/payments/check`, {}).catch(
        () => undefined,
      );
      if (gone) return;
      if (result?.data && result.data.every((p) => p.status !== 'pending')) return router.refresh();
      tries += 1;
      if (tries >= TRIES) return setLooking(false);
      timer = setTimeout(look, PAUSE_MS);
    };
    void look();
    return () => {
      gone = true;
      clearTimeout(timer);
    };
  }, [orderId, router]);

  if (looking && returned) return <Notice>Confirming your payment…</Notice>;
  return (
    <Notice>
      A payment for this order is not finished yet. If you already paid, it will show here as soon
      as the payment provider confirms it. If not, press “Pay now” to go back to the payment page.
    </Notice>
  );
}
