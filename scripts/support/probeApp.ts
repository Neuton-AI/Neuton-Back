import { Controller, Get, Module } from '@nestjs/common';
import { AppModule } from '../../src/app.js';
import type { Logger } from '../../src/lib/logger/types.js';
import { httpClient, testApplication } from './httpClient.js';

@Controller('__/boom')
class ProbeController {
  @Get('security-headers') security() {
    throw new Error('private-boom');
  }
  @Get('permanent') permanent() {
    throw new Error('Query failed', {
      cause: Object.assign(new Error('column private-column does not exist'), {
        code: '42703',
      }),
    });
  }
  @Get('transient') transient() {
    throw Object.assign(
      new Error('private-password CONNECT_TIMEOUT 127.0.0.1:5432'),
      { code: 'CONNECT_TIMEOUT' },
    );
  }
}
@Module({ imports: [AppModule], controllers: [ProbeController] })
class Root {
  readonly marker = true;
}
export async function probeApplication(logger?: Logger) {
  return httpClient(await testApplication(Root, [], { logger }));
}
