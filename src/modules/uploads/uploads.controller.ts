import {
  Body,
  Controller,
  HttpCode,
  Inject,
  Post,
  UseGuards,
} from '@nestjs/common';
import { parseRequest } from '../../http/parse-request.js';
import type { ActorContext } from '../identity/contracts.js';
import { CurrentActor } from '../identity/current-actor.js';
import { ShopGuard } from '../identity/shop.guard.js';
import { downloadSchema } from './contracts.js';
import { UploadsService } from './uploads.service.js';
@Controller('api/v1/uploads')
@UseGuards(ShopGuard)
export class UploadsController {
  private readonly uploads: UploadsService;

  constructor(@Inject(UploadsService) uploads: UploadsService) {
    this.uploads = uploads;
  }
  @Post('presign') presign(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    return this.uploads.presign(actor, body);
  }
  @Post('complete') @HttpCode(202) complete(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    return this.uploads.complete(actor, body);
  }
  @Post('download-url') @HttpCode(200) download(
    @CurrentActor() actor: ActorContext,
    @Body() body: unknown,
  ) {
    const parsed = parseRequest(downloadSchema, body);
    return this.uploads.download(actor, parsed.path, parsed.disposition);
  }
}
