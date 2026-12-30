import {
  type Context,
  defaultTextMapGetter,
  type TextMapGetter,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

export class HttpTraceContextPropagator extends W3CTraceContextPropagator {
  override extract<Carrier>(
    context: Context,
    carrier: Carrier,
    getter: TextMapGetter<Carrier>,
  ): Context {
    const parent = getter.get(carrier, 'traceparent');
    if (typeof parent !== 'string' || parent.includes(',')) return context;

    return super.extract(
      context,
      { traceparent: parent },
      defaultTextMapGetter,
    );
  }
}
