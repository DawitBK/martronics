import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Inject,
  Param,
  Post,
  Query,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import { ZodValidationPipe } from '@martronics/kit';
import type { Request } from 'express';
import { CurrentUser, Public, Roles, type Principal } from '../common/auth.js';
import {
  createPaymentSchema,
  idParamsSchema,
  listRefundsQuerySchema,
  resolveRefundSchema,
  webhookParamsSchema,
  type CreatePayment,
  type ListRefundsQuery,
  type ResolveRefund,
} from './orders.contract.js';
import { PaymentsService } from './payments.service.js';
import { RefundsService } from './refunds.service.js';

const idParams = new ZodValidationPipe(idParamsSchema);

@Controller('api/v1/orders/:id/payments')
export class OrderPaymentsController {
  constructor(@Inject(PaymentsService) private readonly payments: PaymentsService) {}

  @Post()
  pay(
    @CurrentUser() user: Principal,
    @Param(idParams) p: { id: string },
    @Body(new ZodValidationPipe(createPaymentSchema)) body: CreatePayment,
  ) {
    return this.payments.pay(user, p.id, body);
  }

  @Get()
  list(@CurrentUser() user: Principal, @Param(idParams) p: { id: string }) {
    return this.payments.listPayments(user, p.id);
  }

  @Post('check')
  @HttpCode(200)
  check(@CurrentUser() user: Principal, @Param(idParams) p: { id: string }) {
    return this.payments.check(user, p.id);
  }
}

@Controller('api/v1/payments/webhooks')
export class PaymentWebhooksController {
  constructor(
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
  ) {}

  /** Public, because a provider has no account here; the signature over the raw body is the door. */
  @Public()
  @Post(':provider')
  @HttpCode(200)
  async receive(
    @Param(new ZodValidationPipe(webhookParamsSchema)) p: { provider: string },
    @Req() req: RawBodyRequest<Request>,
    @Headers() headers: Record<string, string | string[] | undefined>,
  ) {
    const raw = req.rawBody?.toString('utf8') ?? '';
    const paymentId = await this.payments.handleWebhook(p.provider, raw, headers);
    // The news may be about the refund of that payment.
    if (paymentId) await this.refunds.reconcile(paymentId);
    return { received: true };
  }
}

@Roles('admin')
@Controller('api/v1/refunds')
export class RefundsController {
  constructor(@Inject(RefundsService) private readonly refunds: RefundsService) {}

  @Get()
  list(@Query(new ZodValidationPipe(listRefundsQuerySchema)) query: ListRefundsQuery) {
    return this.refunds.list(query);
  }

  @Post(':id/approve')
  @HttpCode(200)
  approve(@CurrentUser() user: Principal, @Param(idParams) p: { id: string }) {
    return this.refunds.approve(user, p.id);
  }

  @Post(':id/resolve')
  @HttpCode(200)
  resolve(
    @CurrentUser() user: Principal,
    @Param(idParams) p: { id: string },
    @Body(new ZodValidationPipe(resolveRefundSchema)) body: ResolveRefund,
  ) {
    return this.refunds.resolve(user, p.id, body);
  }
}
