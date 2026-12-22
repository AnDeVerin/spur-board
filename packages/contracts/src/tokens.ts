import { z } from 'zod';
import { TOKEN_STATUSES } from './enums.ts';

/** Longest value each field of a token request takes, in characters. */
export const TOKEN_REQUEST_LIMITS = { name: 64, folder: 1024, host: 253 } as const;

/** Control, format and line or paragraph separator characters: they can disguise a prompt. */
const PLAIN_TEXT = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;

/**
 * The body of `POST /v1/tokens/requests` for an operator token: what the operator is asked to
 * approve in Slack.
 */
export const tokenRequestSchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(TOKEN_REQUEST_LIMITS.name)
    .regex(/^[A-Za-z0-9._-]+$/),
  folder: z
    .string()
    .min(1)
    .max(TOKEN_REQUEST_LIMITS.folder)
    .regex(PLAIN_TEXT)
    .refine((value) => value.trim() !== ''),
  host: z.string().min(1).max(TOKEN_REQUEST_LIMITS.host).regex(PLAIN_TEXT),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
});

/**
 * The body of `POST /v1/tokens/requests` for a read-only integration token. The route picks it by
 * an own `kind`; the operator body has none. Whether the projects exist and `validUntil` is in the
 * future is checked by the daemon.
 */
export const integrationTokenRequestSchema = z.strictObject({
  kind: z.literal('integration'),
  ...tokenRequestSchema.shape,
  projects: z
    .array(z.string().min(1))
    .min(1)
    .refine((projects) => new Set(projects).size === projects.length),
  validUntil: z.iso.datetime({ offset: true }).optional(),
});

/** The value `POST /v1/tokens/requests` answers with: the request waits for the operator. */
export const tokenRequestResultSchema = z.strictObject({
  name: z.string(),
  status: z.literal('pending'),
  expiresAt: z.iso.datetime(),
});

/** The value `POST /v1/tokens/status` answers with; `unknown` is a hash the board never saw. */
export const tokenRequestStatusSchema = z.strictObject({
  status: z.enum([...TOKEN_STATUSES, 'unknown']),
});

/**
 * The short request hash the approval prompt and `board token create` both show, so the
 * operator can match the request they approve to the one they made.
 */
export function requestHashOf(hash: string): string {
  return hash.slice(0, 10);
}
