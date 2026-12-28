import { z } from 'zod';

export const orderPaymentSummary = z.looseObject({
  status: z.string(),
});

export const orderPaymentHistory = z.array(
  z.looseObject({
    kind: z.string(),
  }),
);

export const orderPaymentSnapshot = z.looseObject({
  syncVersion: z.number(),
  order: z.looseObject({
    status: z.string(),
    paymentSummary: orderPaymentSummary,
    paymentHistory: orderPaymentHistory,
  }),
});
