import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { parseRequest } from '../../http/parse-request.js';
import type { HttpRequest } from '../../http/request-context.js';
import { sendMutation, syncMutation } from '../../http/sync-mutation.js';
import { AppError, conflict } from '../../lib/errors.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import type { SyncMutation } from '../sync/contracts.js';
import { SyncService } from '../sync/sync.service.js';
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
import { projectOrderResponse } from './order-response.js';
import { OrdersService } from './orders.service.js';

function orderMutation(
  request: HttpRequest,
  id: string | null,
  permission: SyncMutation['action']['permission'],
  status = 200,
) {
  return {
    ...syncMutation(request, 'order', id, permission, status),
    projectResponse: projectOrderResponse,
  };
}

@Controller('api/v1/orders')
@UseGuards(ShopGuard)
export class OrdersController {
  private readonly orders: OrdersService;
  private readonly sync: SyncService;

  constructor(
    @Inject(OrdersService) orders: OrdersService,
    @Inject(SyncService) sync: SyncService,
  ) {
    this.orders = orders;
    this.sync = sync;
  }

  @Get()
  list(@CurrentActor() actor: ActorContext, @Query() query: unknown) {
    return this.orders.list(actor, parseRequest(listOrdersSchema, query));
  }

  @Get(':id')
  detail(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Req() request: HttpRequest,
  ) {
    const id = parseRequest(orderIdSchema, params).id;
    const read = () => this.orders.detail(actor, id);
    return request.headers['x-sync-snapshot'] === 'true'
      ? this.sync.snapshot(actor, 'order', id, read)
      : read();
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
    if (
      mutation.mutationId === undefined &&
      mutation.version === undefined &&
      mutation.baseVersion === undefined
    ) {
      try {
        return projectOrderResponse(
          actor,
          await this.orders.create(
            actor,
            parseRequest(createOrderSchema, body),
          ),
        );
      } catch (error) {
        if (error instanceof AppError && error.details !== undefined) {
          throw new AppError(
            error.statusCode,
            error.code,
            error.message,
            projectOrderResponse(actor, error.details),
          );
        }
        throw error;
      }
    }
    const result = await this.sync.mutate(
      actor,
      { ...mutation, transactionIsolation: 'serializable' },
      async (tx, afterCommit) => {
        const input = parseRequest(createOrderSchema, body);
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
    const id = parseRequest(orderIdSchema, params).id;
    const mutation = orderMutation(request, id, 'orders.edit');
    const input = parseRequest(updateOrderSchema, body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, transactionIsolation: 'serializable' },
      async (tx, afterCommit, version) => {
        const detail = await this.orders
          .inTransaction(tx, afterCommit)
          .edit(actor, id, input);
        return { ...detail, syncVersion: version };
      },
    );
    if (
      typeof result.body === 'object' &&
      result.body &&
      'syncConflict' in result.body
    ) {
      throw conflict(
        'This order changed. Reopen it before saving your changes.',
      );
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
    const id = parseRequest(orderIdSchema, params).id;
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
    const id = parseRequest(orderIdSchema, params).id;
    const mutation = orderMutation(request, id, 'orders.undo_delivery');
    parseRequest(undoDeliverySchema, body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const detail = await this.orders
          .inTransaction(tx, afterCommit)
          .undoDelivery(actor, id);
        return { ...detail, syncVersion: version };
      },
    );
    if (
      typeof result.body === 'object' &&
      result.body &&
      'syncConflict' in result.body
    ) {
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
    const id = parseRequest(orderIdSchema, params).id;
    const mutation = orderMutation(request, id, 'payments.record');
    const input = parseRequest(recordPaymentSchema, body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const detail = await this.orders
          .inTransaction(tx, afterCommit)
          .recordPayment(actor, id, input);
        return { ...detail, syncVersion: version };
      },
    );
    if (
      typeof result.body === 'object' &&
      result.body &&
      'syncConflict' in result.body
    ) {
      throw conflict(
        'This order changed. Reopen it before recording a payment.',
      );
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
    const id = parseRequest(orderIdSchema, params).id;
    const mutation = orderMutation(request, id, 'payments.record_refund');
    const input = parseRequest(recordRefundSchema, body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const detail = await this.orders
          .inTransaction(tx, afterCommit)
          .recordRefund(actor, id, input);
        return { ...detail, syncVersion: version };
      },
    );
    if (
      typeof result.body === 'object' &&
      result.body &&
      'syncConflict' in result.body
    ) {
      throw conflict(
        'This order changed. Reopen it before recording a refund.',
      );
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
    const id = parseRequest(orderIdSchema, params).id;
    const mutation = orderMutation(request, id, 'orders.cancel');
    const decision = parseRequest(cancelOrderSchema, body);
    const result = await this.sync.mutate(
      actor,
      { ...mutation, requireExistingDocument: true },
      async (tx, afterCommit, version) => {
        const result = await this.orders
          .inTransaction(tx, afterCommit)
          .cancel(actor, id, decision);
        if (result.outcome === 'deleted') return result;
        return { ...result, syncVersion: version };
      },
    );
    if (
      typeof result.body === 'object' &&
      result.body &&
      'syncConflict' in result.body
    ) {
      throw conflict('This order changed. Reload it before canceling.');
    }
    return sendMutation(response, result);
  }
}
