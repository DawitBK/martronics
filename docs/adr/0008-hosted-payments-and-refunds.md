# ADR-0008: Payments on the provider's page, and refunds

**Status:** accepted. Extends the payment part of ADR-0004.

Chapa, Telebirr and Stripe do not charge in one call: the buyer goes to the provider's page and the
result comes later. The provider port now has two shapes. A direct provider still has `charge` (the test
provider does). A hosted provider has `startCheckout`, `readWebhook`, `verify`, `refund` and
`refundStatus`.

## Only the provider's own answer pays an order

A webhook, or a buyer who comes back, is a reason to look and nothing more. The webhook's signature is
checked over the raw body, it may then name one payment, and the API asks the provider server to server.
The order is paid only when the provider says so **and** the amount and the currency are exactly those of
the order. Writing the answer down (`PaymentsService.settle`) is the only place where an order becomes
paid. It locks the order and the payment and can run any number of times, so repeated webhooks, a
webhook before the return, and both at once end the same way.

## What can go wrong

| Case                                | What happens                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| The provider is down at the start   | The payment failed, nothing was charged, the buyer can try again at once.                                                                 |
| The provider is down at a check     | Nothing changes; the webhook gets 503 so that it comes again, and the background check looks later.                                       |
| The buyer presses Pay again         | They return to the same open page. A second one could be paid twice.                                                                      |
| The buyer never returns             | A background check asks after 2 minutes, then less and less often. After 24 hours the payment is given up; the order can still be paid.   |
| A payment arrives after that        | It is still looked for during 7 days (and by webhook at any time), and pays the order if the order still waits, otherwise it is refunded. |
| Paid after the order was cancelled  | A refund is requested. The order stays cancelled and the stock stays free.                                                                |
| Paid twice, or not the right amount | A refund is requested for what really arrived. After a wrong amount the order can still be paid.                                          |
| Stock runs out during the payment   | It cannot: the order took its stock when it was placed (ADR-0004) and holds it until it is cancelled.                                     |

An unpaid order still holds its stock until someone cancels it. Cancelling old unpaid orders by itself is
a decision for the shop and is not part of this change.

## Refunds

The refund row and the `payment.refund-required` event are written in the transaction that finds the
money, so a refund does not depend on the dispatcher. An administrator (not a manager) approves it. The
row becomes `processing`, and that is committed, before the provider is called.

- A unique index allows one refund per payment, for the whole amount received.
- A second click, or a second administrator, finds the refund in progress and gets 409.
- If the provider gives no clear answer, the refund stays in progress and is never repeated by itself.
  Ten minutes later an administrator can look at the provider's own site and record that it was made, or
  that it was not. A try after "it was not" uses the **same** reference, so the provider can refuse the copy.
  Once the provider has accepted a refund, only the provider can end it as not done.
- When the provider itself ends a refund as not done, the next approval uses a new reference.
- A refund the provider cannot make from here can be made by hand and recorded, with a note.

The customer sees "will be refunded" or "refunded" on the order and gets an e-mail for each. All steps are in
the audit log of the order.
