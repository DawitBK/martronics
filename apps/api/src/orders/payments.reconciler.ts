import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import { PAYMENT_OPTIONS, PaymentsService, type PaymentOptions } from './payments.service.js';
import { RefundsService } from './refunds.service.js';

/**
 * Asks the provider about payments and refunds that nobody reported: the buyer closed the tab, the
 * webhook got lost, or the provider needed days. Several API processes can run it at once.
 */
@Injectable()
export class PaymentsReconciler implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Payments');
  private timer: NodeJS.Timeout | undefined;
  private pass: Promise<void> | undefined;

  constructor(
    @Inject(PaymentsService) private readonly payments: PaymentsService,
    @Inject(RefundsService) private readonly refunds: RefundsService,
    @Inject(PAYMENT_OPTIONS) private readonly options: PaymentOptions,
  ) {}

  onModuleInit(): void {
    if (this.options.checkMs <= 0) return;
    this.timer = setInterval(() => {
      this.pass ??= this.run()
        .catch((error: unknown) => {
          this.logger.error(`Open payments could not be checked: ${(error as Error).message}`);
        })
        .finally(() => {
          this.pass = undefined;
        });
    }, this.options.checkMs);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.pass;
  }

  async run(): Promise<void> {
    await this.payments.reconcile();
    await this.refunds.reconcile();
  }
}
