import { z } from 'zod';
import { ERRORS, errorContextSchema, recoverySchema, type ErrorCode } from './errors.ts';

export const successEnvelopeSchema = z.strictObject({
  ok: z.literal(true),
  requestId: z.string().min(1),
  value: z.unknown(),
});
export const errorDetailSchema = z.strictObject({
  code: z.enum(Object.keys(ERRORS) as [ErrorCode, ...ErrorCode[]]),
  requestId: z.string().min(1),
  message: z.string(),
  hint: z.string(),
  docs: z.string(),
  recovery: recoverySchema,
  context: errorContextSchema,
  trace: z.strictObject({ requestId: z.string(), logLocation: z.literal('daemon log') }).optional(),
});
export const errorEnvelopeSchema = z.strictObject({
  ok: z.literal(false),
  requestId: z.string().min(1),
  error: errorDetailSchema,
});
