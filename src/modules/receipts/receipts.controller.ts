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
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { SyncService } from '../sync/sync.service.js';
import {
  receiptIdSchema,
  receiptPatchSchema,
  receiptQuerySchema,
  verifySchema,
} from './contracts.js';
import { ReceiptsService } from './receipts.service.js';
@Controller('api/v1/receipts')
@UseGuards(ShopGuard)
export class ReceiptsController {
  private readonly receipts: ReceiptsService;
  private readonly sync: SyncService;

  constructor(
    @Inject(ReceiptsService) receipts: ReceiptsService,
    @Inject(SyncService) sync: SyncService,
  ) {
    this.receipts = receipts;
    this.sync = sync;
  }
  @Get() list(@CurrentActor() actor: ActorContext, @Query() query: unknown) {
    return this.receipts.list(actor, parseRequest(receiptQuerySchema, query));
  }
  @Get('queue/pending-count') pending(@CurrentActor() actor: ActorContext) {
    return this.receipts.pending(actor);
  }
  @Get(':id/status') status(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
  ) {
    return this.receipts.status(
      actor,
      parseRequest(receiptIdSchema, params).id,
    );
  }
  @Get(':id') detail(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Req() request: HttpRequest,
  ) {
    const id = parseRequest(receiptIdSchema, params).id;
    const read = () => this.receipts.detail(actor, id);
    return request.headers['x-sync-snapshot'] === 'true'
      ? this.sync.snapshot(actor, 'receipt', id, read)
      : read();
  }
  @Patch(':id') async edit(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = parseRequest(receiptIdSchema, params).id;
    const input = parseRequest(receiptPatchSchema, body);
    const result = await this.sync.mutate(
      actor,
      syncMutation(request, 'receipt', id, 'receipts.edit_draft'),
      async (tx, afterCommit) => {
        return this.receipts
          .inTransaction(tx, afterCommit)
          .edit(actor, id, input);
      },
    );
    return sendMutation(response, result);
  }
  @Post(':id/verify') @HttpCode(200) async verify(
    @CurrentActor() actor: ActorContext,
    @Param() params: unknown,
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: Response,
  ) {
    const id = parseRequest(receiptIdSchema, params).id;
    const input = parseRequest(verifySchema, body);
    const result = await this.sync.mutate(
      actor,
      syncMutation(request, 'receipt', id, 'receipts.verify'),
      async (tx, afterCommit) => {
        return this.receipts
          .inTransaction(tx, afterCommit)
          .verify(actor, id, input);
      },
    );
    return sendMutation(response, result);
  }
}
