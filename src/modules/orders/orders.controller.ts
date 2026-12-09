import type { Response } from 'express';
import type { HttpRequest } from '../../http/request-context.js';
import { syncMutation, sendMutation } from '../../http/sync-mutation.js';
import { SyncService } from '../sync/sync.service.js';
import type { SyncMutation } from '../sync/contracts.js';
import { AppError, conflict } from '../../lib/errors.js';
import {
  Req,
  Res,
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ShopGuard } from '../identity/shop.guard.js';
import { CurrentActor } from '../identity/current-actor.js';
import type { ActorContext } from '../identity/contracts.js';
import { OrdersService } from './orders.service.js';
import { projectOrderResponse } from './order-response.js';
import {
  cancelOrderSchema,
  createOrderSchema,
  listOrdersSchema,
  orderIdSchema,
  recordPaymentSchema,
  recordRefundSchema,
  undoDeliverySchema,
  updateOrderSchema,
} from './contracts.js';

function orderMutation(request: HttpRequest, id: string | null, permission: SyncMutation['action']['permission'], status = 200) {
  return { ...syncMutation(request, 'order', id, permission, status), projectResponse: projectOrderResponse };
}

@Controller('api/v1/orders')
@UseGuards(ShopGuard)
export class OrdersController {
  constructor(
    @Inject(OrdersService) private readonly orders: OrdersService,
    @Inject(SyncService) private readonly sync: SyncService,
  ) {}

  @Get()
  list(@CurrentActor() actor: ActorContext, @Query() query: unknown) {
    return this.orders.list(actor, listOrdersSchema.parse(query));
  }

  @Get(':id')
  detail(@CurrentActor() actor: ActorContext, @Param() params: unknown, @Req() request: HttpRequest) {
    const id = orderIdSchema.parse(params).id;
    const read = () => this.orders.detail(actor, id);
    return request.headers['x-sync-snapshot'] === 'true' ? this.sync.snapshot(actor, 'order', id, read) : read();
  }

  @Post()
  @HttpCode(201)
  async create(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const mutation = orderMutation(request, null, 'orders.create', 201);
    if (mutation.mutationId === undefined && mutation.version === undefined && mutation.baseVersion === undefined) {
      try {
        return projectOrderResponse(actor, await this.orders.create(actor, createOrderSchema.parse(body)));
      } catch (error) {
        if (error instanceof AppError && error.details !== undefined) {
          throw new AppError(error.statusCode, error.code, error.message, projectOrderResponse(actor, error.details));
        }
        throw error;
      }
    }
    const result = await this.sync.mutate(
      actor,
      { ...mutation, transactionIsolation: 'serializable' },
      async (tx, afterCommit) => {
        const input = createOrderSchema.parse(body);
        return this.orders.inTransaction(tx, afterCommit).create(actor, input);
      },
    );
    return sendMutation(response, result);
  }

  @Patch(':id')
  async edit(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = orderIdSchema.parse(params).id;
    const mutation = orderMutation(request, id, 'orders.edit');
    const input = updateOrderSchema.parse(body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, transactionIsolation: 'serializable' },
      async (tx, afterCommit, version) => {
        const detail = await this.orders.inTransaction(tx, afterCommit).edit(actor, id, input);
        return { ...detail, syncVersion: version };
      },
    );
    if (typeof result.body === 'object' && result.body && 'syncConflict' in result.body) {
      throw conflict('This order changed. Reopen it before saving your changes.');
    }
    return sendMutation(response, result);
  }

  @Post(':id/verify')
  @HttpCode(200)
  async verify(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = orderIdSchema.parse(params).id;
    const result = await this.sync.mutate(
      actor,
      orderMutation(request, id, 'orders.mark_delivered'),
      async (tx, afterCommit) => {
        return this.orders.inTransaction(tx, afterCommit).verify(actor, id);
      },
    );
    return sendMutation(response, result);
  }

  @Post(':id/undo-delivery')
  @HttpCode(200)
  async undoDelivery(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = orderIdSchema.parse(params).id;
    const mutation = orderMutation(request, id, 'orders.undo_delivery');
    undoDeliverySchema.parse(body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const detail = await this.orders.inTransaction(tx, afterCommit).undoDelivery(actor, id);
        return { ...detail, syncVersion: version };
      },
    );
    if (typeof result.body === 'object' && result.body && 'syncConflict' in result.body) {
      throw conflict('This order changed. Reopen it before undoing delivery.');
    }
    return sendMutation(response, result);
  }

  @Post(':id/payments')
  @HttpCode(200)
  async recordPayment(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = orderIdSchema.parse(params).id;
    const mutation = orderMutation(request, id, 'payments.record');
    const input = recordPaymentSchema.parse(body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const detail = await this.orders.inTransaction(tx, afterCommit).recordPayment(actor, id, input);
        return { ...detail, syncVersion: version };
      },
    );
    if (typeof result.body === 'object' && result.body && 'syncConflict' in result.body) {
      throw conflict('This order changed. Reopen it before recording a payment.');
    }
    return sendMutation(response, result);
  }

  @Post(':id/refund')
  @HttpCode(200)
  async recordRefund(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = orderIdSchema.parse(params).id;
    const mutation = orderMutation(request, id, 'payments.record_refund');
    const input = recordRefundSchema.parse(body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const detail = await this.orders.inTransaction(tx, afterCommit).recordRefund(actor, id, input);
        return { ...detail, syncVersion: version };
      },
    );
    if (typeof result.body === 'object' && result.body && 'syncConflict' in result.body) {
      throw conflict('This order changed. Reopen it before recording a refund.');
    }
    return sendMutation(response, result);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  async cancel(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = orderIdSchema.parse(params).id;
    const mutation = orderMutation(request, id, 'orders.cancel');
    const decision = cancelOrderSchema.parse(body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const result = await this.orders.inTransaction(tx, afterCommit).cancel(actor, id, decision);
        if (result.outcome === 'deleted') return result;
        return { ...result, syncVersion: version };
      },
    );
    if (typeof result.body === 'object' && result.body && 'syncConflict' in result.body) {
      throw conflict('This order changed. Reload it before canceling.');
    }
    return sendMutation(response, result);
  }
}
