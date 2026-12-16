import { z } from 'zod';

export const NOTIFICATION_TYPES = [
  'job_posted',
  'proposal_submitted',
  'proposal_received',
  'proposal_under_review',
  'proposal_accepted',
  'proposal_rejected',
  'contract_started',
  'contract_offer',
  'contract_ended',
  'milestone_funded',
  'milestone_submitted',
  'milestone_approved',
  'milestone_revision',
  'milestone_released',
  'message_received',
  'meeting_scheduled',
  'payment_received',
  'payout_sent',
  'system',
] as const;

export type SharedNotificationType = (typeof NOTIFICATION_TYPES)[number] | (string & {});

export interface SharedNotificationItem {
  id: string;
  userId: string;
  type: SharedNotificationType;
  title: string;
  message: string;
  link: string | null;
  read: boolean;
  readAt: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export const CreateNotificationSchema = z.object({
  userId: z.string().uuid('userId must be a valid UUID.'),
  type: z.string().min(1, 'type is required.'),
  title: z.string().min(1, 'title is required.').max(300),
  message: z.string().min(1, 'message is required.').max(2000),
  link: z.string().nullable().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  idempotencyKey: z.string().max(300).nullable().optional(),
});

export type CreateNotificationPayload = z.infer<typeof CreateNotificationSchema>;

export const GetNotificationsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
  unreadOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

export interface ServiceHealthResponse {
  status: 'ok' | 'degraded';
  service: string;
  timestamp: string;
  uptimeSeconds: number;
  details?: Record<string, unknown>;
}
