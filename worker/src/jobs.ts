import { z } from 'zod';
import { PubkeySchema } from '@nexus/shared';

export const PurseriJobSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('tx.reconcile'),
    ownerPubkey: PubkeySchema,
    requestId: z.string().min(1),
    txSignature: z.string().min(1),
    enqueuedAt: z.string().datetime(),
  }),
  z.object({
    type: z.literal('task.expire_check'),
    ownerPubkey: PubkeySchema,
    taskId: z.string().min(1),
    enqueuedAt: z.string().datetime(),
  }),
  z.object({
    type: z.literal('audit.verify'),
    ownerPubkey: PubkeySchema,
    enqueuedAt: z.string().datetime(),
  }),
]);

export type PurseriJob = z.infer<typeof PurseriJobSchema>;
