import { getAdminSupabaseClient } from '../supabase/admin';
import { queueAndDispatchEmail } from '../email/queue';

export type EmailDeliveryStatus = 'sent' | 'queued' | 'not_sent';

export interface MeetingEmailDeliveryReport {
  freelancerEmailStatus: EmailDeliveryStatus;
  clientEmailStatus: EmailDeliveryStatus;
  details: string;
}

export interface MeetingEmailDispatchInput {
  meetingId: string;
  proposalId: string;
  jobTitle: string;
  organizerId: string;
  organizerEmail?: string | null;
  freelancerId: string;
  topic: string;
  formattedDate: string;
  formattedTime: string;
  timezone?: string;
  durationMinutes: number;
  platform: string;
  meetingLink?: string;
  notes?: string;
  conversationId?: string;
}

/**
 * Isolated optional privileged email dispatcher for MCP meeting scheduling.
 * Never throws: if service-role credentials or email transport are unavailable,
 * it accurately reports `not_sent`.
 */
export async function dispatchMeetingEmailsSafely(
  input: MeetingEmailDispatchInput
): Promise<MeetingEmailDeliveryReport> {
  let admin: ReturnType<typeof getAdminSupabaseClient>;
  try {
    admin = getAdminSupabaseClient();
  } catch {
    return {
      freelancerEmailStatus: 'not_sent',
      clientEmailStatus: 'not_sent',
      details: 'Email dispatch skipped: privileged admin client is not configured in this environment.',
    };
  }

  let freelancerEmailStatus: EmailDeliveryStatus = 'not_sent';
  let clientEmailStatus: EmailDeliveryStatus = 'not_sent';
  const notes: string[] = [];

  try {
    const [{ data: freelancerAuth }, { data: freelancerProfile }, { data: clientProfile }] =
      await Promise.all([
        admin.auth.admin.getUserById(input.freelancerId),
        admin.from('profiles').select('full_name').eq('id', input.freelancerId).maybeSingle(),
        admin.from('profiles').select('full_name').eq('id', input.organizerId).maybeSingle(),
      ]);

    const freelancerEmail = freelancerAuth?.user?.email;
    const freelancerName =
      freelancerProfile?.full_name ||
      freelancerAuth?.user?.user_metadata?.full_name ||
      'Candidate';
    const clientName = clientProfile?.full_name || 'Client';

    if (freelancerEmail) {
      const res = await queueAndDispatchEmail({
        eventType: 'meeting_scheduled',
        templateKey: 'meeting_scheduled_v1',
        recipientEmail: freelancerEmail,
        recipientUserId: input.freelancerId,
        subject: `Meeting Scheduled: Consultation for "${input.jobTitle}"`,
        payload: {
          recipientName: freelancerName,
          organizerName: clientName,
          jobTitle: input.jobTitle,
          meetingTopic: input.topic,
          meetingDate: input.formattedDate,
          meetingTime: input.formattedTime,
          meetingTimezone: input.timezone || undefined,
          durationMinutes: input.durationMinutes,
          platform: input.platform,
          meetingLink: input.meetingLink || undefined,
          notes: input.notes || undefined,
          conversationId: input.conversationId || undefined,
          role: 'freelancer',
          accountState: 'existing_account',
        },
        relatedEntityId: input.conversationId || input.proposalId,
        idempotencyKey: `email:meeting:${input.meetingId}:freelancer`,
        immediate: true,
      });
      freelancerEmailStatus = !res.success
        ? 'not_sent'
        : (res.batchResult?.sentCount ?? 0) > 0
        ? 'sent'
        : 'queued';
    } else {
      notes.push('Freelancer email address unavailable.');
    }

    let clientEmail = input.organizerEmail || null;
    if (!clientEmail) {
      const { data: clientAuth } = await admin.auth.admin.getUserById(input.organizerId);
      clientEmail = clientAuth?.user?.email || null;
    }

    if (clientEmail) {
      const res = await queueAndDispatchEmail({
        eventType: 'meeting_scheduled',
        templateKey: 'meeting_scheduled_v1',
        recipientEmail: clientEmail,
        recipientUserId: input.organizerId,
        subject: `Meeting Confirmed: Consultation with ${freelancerName} for "${input.jobTitle}"`,
        payload: {
          recipientName: clientName,
          organizerName: clientName,
          jobTitle: input.jobTitle,
          meetingTopic: input.topic,
          meetingDate: input.formattedDate,
          meetingTime: input.formattedTime,
          meetingTimezone: input.timezone || undefined,
          durationMinutes: input.durationMinutes,
          platform: input.platform,
          meetingLink: input.meetingLink || undefined,
          notes: input.notes || undefined,
          conversationId: input.conversationId || undefined,
          role: 'client',
          accountState: 'existing_account',
        },
        relatedEntityId: input.conversationId || input.proposalId,
        idempotencyKey: `email:meeting:${input.meetingId}:client`,
        immediate: true,
      });
      clientEmailStatus = !res.success
        ? 'not_sent'
        : (res.batchResult?.sentCount ?? 0) > 0
        ? 'sent'
        : 'queued';
    } else {
      notes.push('Organizer email address unavailable.');
    }
  } catch (err) {
    notes.push(err instanceof Error ? err.message : 'Email dispatch failed.');
  }

  return {
    freelancerEmailStatus,
    clientEmailStatus,
    details:
      notes.length > 0
        ? notes.join(' ')
        : `Freelancer email: ${freelancerEmailStatus}; Client email: ${clientEmailStatus}.`,
  };
}
