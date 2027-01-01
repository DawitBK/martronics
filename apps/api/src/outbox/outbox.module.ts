import { Module, type DynamicModule } from '@nestjs/common';
import { MAILER, type Mailer } from './mailer.js';
import { OutboxController } from './outbox.controller.js';
import { OUTBOX_OPTIONS, OutboxDispatcher, type OutboxOptions } from './outbox.dispatcher.js';
import { OutboxService } from './outbox.service.js';

@Module({})
export class OutboxModule {
  static register(options: OutboxOptions, mailer: Mailer): DynamicModule {
    return {
      module: OutboxModule,
      controllers: [OutboxController],
      providers: [
        OutboxDispatcher,
        OutboxService,
        { provide: OUTBOX_OPTIONS, useValue: options },
        { provide: MAILER, useValue: mailer },
      ],
    };
  }
}
