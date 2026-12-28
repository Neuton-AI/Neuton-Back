import { z } from 'zod';

function passwordSchema(minimum: number) {
  const maximum = 128;
  return z.string().superRefine((password, context) => {
    if (password.length < minimum) {
      context.addIssue({
        code: 'too_small',
        origin: 'string',
        minimum,
        inclusive: true,
      });
    }
    if (password.length > maximum) {
      context.addIssue({
        code: 'too_big',
        origin: 'string',
        maximum,
        inclusive: true,
      });
    }
  });
}

export const existingPasswordSchema = passwordSchema(1);
export const newPasswordSchema = passwordSchema(10);
