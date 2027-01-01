import { Module, type DynamicModule } from '@nestjs/common';
import { CartController } from '../cart/cart.controller.js';
import { CartService } from '../cart/cart.service.js';
import { OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';
import { PAYMENT_PROVIDER, type PaymentProvider } from './payment-provider.js';
import {
  OrderPaymentsController,
  PaymentWebhooksController,
  RefundsController,
} from './payments.controller.js';
import { PaymentsReconciler } from './payments.reconciler.js';
import { PAYMENT_OPTIONS, PaymentsService, type PaymentOptions } from './payments.service.js';
import { RefundsService } from './refunds.service.js';

@Module({})
export class OrdersModule {
  static register(provider: PaymentProvider, options: PaymentOptions): DynamicModule {
    return {
      module: OrdersModule,
      controllers: [
        CartController,
        OrdersController,
        OrderPaymentsController,
        PaymentWebhooksController,
        RefundsController,
      ],
      providers: [
        CartService,
        OrdersService,
        PaymentsService,
        RefundsService,
        PaymentsReconciler,
        { provide: PAYMENT_PROVIDER, useValue: provider },
        { provide: PAYMENT_OPTIONS, useValue: options },
      ],
    };
  }
}
