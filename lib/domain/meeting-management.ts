import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { getPublicProfilesMap, type PublicProfileSummary } from './public-profiles';
import type {
  MeetingEmailDeliveryReport,
  MeetingEmailDispatchInput,
} from './meeting-email';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const TIME_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const HIRING_COMPANY_ROLES = new Set(['owner', 'admin', 'hiring_manager']);

export const ScheduleMeetingParamsSchema = z
  .object({
    proposalId: z.string().uuid('Valid proposal ID is required.'),
    topic: z
      .string()
      .trim()
      .min(3, 'Meeting topic must be at least 3 characters.')
      .max(200)
      .optional()
      .default('Project Consultation & Scope Discussion'),
    date: z
      .string()
      .trim()
      .regex(DATE_REGEX, 'Date must be in YYYY-MM-DD format.'),
    time: z
      .string()
      .trim()
      .regex(TIME_REGEX, 'Time must be in 24-hour HH:MM format.'),
    timezone: z.string().trim().min(1).max(100).optional(),
    durationMinutes: z
      .number()
      .int('Duration must be a whole number of minutes.')
      .min(15, 'Duration must be at least 15 minutes.')
      .max(480, 'Duration must not exceed 480 minutes.')
      .optional()
      .default(30),
    platform: z
      .string()
      .trim()
      .min(2, 'Platform is required.')
      .max(100)
      .optional()
      .default('Google Meet'),
    meetingLink: z.string().trim().url('Meeting link must be a valid URL.').max(500).optional(),
    notes: z.string().trim().max(2000).optional(),
    conversationId: z.string().uuid('Invalid conversation ID.').optional(),
  })
  .strict();

export const GetMeetingDetailsParamsSchema = z
  .object({
    meetingId: z.string().uuid('Invalid meeting ID.'),
  })
  .strict();

export const GetUpcomingMeetingsParamsSchema = z
  .object({
    fromDate: z.string().trim().regex(DATE_REGEX, 'fromDate must be YYYY-MM-DD.').optional(),
    toDate: z.string().trim().regex(DATE_REGEX, 'toDate must be YYYY-MM-DD.').optional(),
    page: z.number().int().min(1).optional().default(1),
    limit: z.number().int().min(1).max(50).optional().default(20),
  })
  .strict();

export type ScheduleMeetingParams = z.infer<typeof ScheduleMeetingParamsSchema>;
export type GetUpcomingMeetingsParams = z.infer<typeof GetUpcomingMeetingsParamsSchema>;

export interface ManagedMeeting {
  meetingId: string;
  proposalId: string;
  jobId: string | null;
  jobTitle: string | null;
  topic: string;
  meetingDate: string;
  meetingTime: string;
  scheduledAtIso: string;
  timezone: string | null;
  durationMinutes: number;
  platform: string;
  meetingLink: string | null;
  notes: string | null;
  conversationId: string | null;
  organizerId: string | null;
  freelancerId: string | null;
  organizer?: PublicProfileSummary | null;
  freelancer?: PublicProfileSummary | null;
  status: 'scheduled';
  createdAt: string;
}

export type MeetingEmailDispatcher = (
  input: MeetingEmailDispatchInput
) => Promise<MeetingEmailDeliveryReport>;

function parseAndValidateMeetingDateTime(
  dateStr: string,
  timeStr: string
): { valid: true; iso: string; dateObj: Date } | { valid: false; error: string } {
  if (!DATE_REGEX.test(dateStr) || !TIME_REGEX.test(timeStr)) {
    return { valid: false, error: 'Invalid meeting date or time format.' };
  }

  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = timeStr.split(':').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, 0));

  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d
  ) {
    return { valid: false, error: 'Invalid calendar date.' };
  }

  if (dt.getTime() <= Date.now()) {
    return { valid: false, error: 'Meeting date and time must be in the future.' };
  }

  return { valid: true, iso: dt.toISOString(), dateObj: dt };
}

function formatReadableDateTime(dateStr: string, timeStr: string): {
  formattedDate: string;
  formattedTime: string;
} {
  try {
    const dt = new Date(`${dateStr}T${timeStr}:00`);
    return {
      formattedDate: dt.toLocaleDateString('en-US', {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      }),
      formattedTime: dt.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        hour12: true,
      }),
    };
  } catch {
    return { formattedDate: dateStr, formattedTime: timeStr };
  }
}

interface RawMeetingNotificationRow {
  id: string;
  user_id: string;
  title: string;
  created_at: string;
  metadata?: Record<string, unknown> | null;
}

function mapNotificationToMeeting(
  row: RawMeetingNotificationRow,
  profiles: Map<string, PublicProfileSummary>
): ManagedMeeting | null {
  const meta = row.metadata || {};
  const proposalId = typeof meta.proposalId === 'string' ? meta.proposalId : null;
  const meetingDate = typeof meta.meetingDate === 'string' ? meta.meetingDate : null;
  const meetingTime = typeof meta.meetingTime === 'string' ? meta.meetingTime : null;
  if (!proposalId || !meetingDate || !meetingTime) {
    return null;
  }

  const organizerId = typeof meta.organizerId === 'string' ? meta.organizerId : null;
  const freelancerId = typeof meta.freelancerId === 'string' ? meta.freelancerId : null;

  return {
    meetingId: typeof meta.meetingId === 'string' ? meta.meetingId : row.id,
    proposalId,
    jobId: typeof meta.jobId === 'string' ? meta.jobId : null,
    jobTitle: typeof meta.jobTitle === 'string' ? meta.jobTitle : null,
    topic:
      typeof meta.meetingTopic === 'string'
        ? meta.meetingTopic
        : 'Project Consultation & Scope Discussion',
    meetingDate,
    meetingTime,
    scheduledAtIso:
      typeof meta.scheduledAtIso === 'string'
        ? meta.scheduledAtIso
        : `${meetingDate}T${meetingTime}:00.000Z`,
    timezone: typeof meta.timezone === 'string' ? meta.timezone : null,
    durationMinutes:
      typeof meta.durationMinutes === 'number' ? meta.durationMinutes : 30,
    platform: typeof meta.platform === 'string' ? meta.platform : 'Google Meet',
    meetingLink: typeof meta.meetingLink === 'string' ? meta.meetingLink : null,
    notes: typeof meta.notes === 'string' ? meta.notes : null,
    conversationId:
      typeof meta.conversationId === 'string' ? meta.conversationId : null,
    organizerId,
    freelancerId,
    organizer: organizerId ? (profiles.get(organizerId) ?? null) : null,
    freelancer: freelancerId ? (profiles.get(freelancerId) ?? null) : null,
    status: 'scheduled',
    createdAt: row.created_at,
  };
}

/**
 * Client/hiring-manager only: schedule a consultation meeting for a proposal
 * via `ctx.supabase`, advancing `submitted` / `under_review` proposals to `interviewing`,
 * recording participant notifications, and optionally dispatching invitation emails.
 */
export async function scheduleMeetingWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: ScheduleMeetingParams,
  options: {
    organizerEmail?: string | null;
    emailDispatcher?: MeetingEmailDispatcher;
  } = {}
): Promise<{
  success: boolean;
  meeting?: ManagedMeeting;
  proposalStatus?: string;
  notificationCreated?: boolean;
  emailDelivery?: MeetingEmailDeliveryReport;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = ScheduleMeetingParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const input = parsed.data;
  const dateCheck = parseAndValidateMeetingDateTime(input.date, input.time);
  if (!dateCheck.valid) {
    return {
      success: false,
      error: dateCheck.error,
      code: 'VALIDATION_ERROR',
    };
  }

  // 1. Fetch proposal & parent job via user-scoped client
  const { data: proposal, error: propErr } = await supabase
    .from('proposals')
    .select('id, job_id, freelancer_id, status')
    .eq('id', input.proposalId)
    .maybeSingle();

  if (propErr) {
    return { success: false, error: propErr.message, code: 'DATABASE_ERROR' };
  }
  if (!proposal) {
    return {
      success: false,
      error: 'Proposal not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  if (proposal.status === 'rejected' || proposal.status === 'withdrawn') {
    return {
      success: false,
      error: `Cannot schedule a meeting for a proposal in "${proposal.status}" status.`,
      code: 'INVALID_STATE_TRANSITION',
    };
  }

  const { data: job, error: jobErr } = await supabase
    .from('jobs')
    .select('id, client_id, company_id, title')
    .eq('id', proposal.job_id)
    .maybeSingle();

  if (jobErr) {
    return { success: false, error: jobErr.message, code: 'DATABASE_ERROR' };
  }
  if (!job) {
    return { success: false, error: 'Parent job not found.', code: 'NOT_FOUND' };
  }

  let isAuthorized = job.client_id === userId;
  if (!isAuthorized && job.company_id) {
    const { data: member } = await supabase
      .from('company_members')
      .select('role')
      .eq('company_id', job.company_id)
      .eq('user_id', userId)
      .maybeSingle();

    if (member && HIRING_COMPANY_ROLES.has(String(member.role))) {
      isAuthorized = true;
    }
  }

  if (!isAuthorized) {
    return {
      success: false,
      error: 'Only the job owner or an authorized company hiring manager can schedule a meeting.',
      code: 'FORBIDDEN',
    };
  }

  // 2. Advance proposal stage to 'interviewing' if submitted or under_review
  let currentProposalStatus = String(proposal.status);
  if (currentProposalStatus === 'submitted' || currentProposalStatus === 'under_review') {
    const { error: stageErr } = await supabase
      .from('proposals')
      .update({ status: 'interviewing' })
      .eq('id', proposal.id);

    if (!stageErr) {
      currentProposalStatus = 'interviewing';
    }
  }

  // 3. Record participant notifications via `send_notification` RPC
  const meetingId = randomUUID();
  const { formattedDate, formattedTime } = formatReadableDateTime(input.date, input.time);
  const profiles = await getPublicProfilesMap(supabase, [userId, proposal.freelancer_id]);
  const organizerName = profiles.get(userId)?.fullName || 'Client';

  const meetingMetadata = {
    meetingId,
    proposalId: proposal.id,
    jobId: job.id,
    jobTitle: job.title,
    meetingTopic: input.topic,
    meetingDate: input.date,
    meetingTime: input.time,
    scheduledAtIso: dateCheck.iso,
    timezone: input.timezone ?? null,
    durationMinutes: input.durationMinutes,
    platform: input.platform,
    meetingLink: input.meetingLink ?? null,
    notes: input.notes ?? null,
    conversationId: input.conversationId ?? null,
    organizerId: userId,
    freelancerId: proposal.freelancer_id,
  };

  let notificationCreated = false;
  const { error: freelancerNotifErr } = await supabase.rpc('send_notification', {
    p_user_id: proposal.freelancer_id,
    p_type: 'proposal_status_updated',
    p_title: 'Consultation Meeting Scheduled',
    p_message: `${organizerName} scheduled a consultation meeting with you for "${job.title}".`,
    p_link: input.conversationId ? `/messages/${input.conversationId}` : '/freelancer',
    p_metadata: meetingMetadata,
  });

  if (!freelancerNotifErr) {
    notificationCreated = true;
  }

  // Also record organizer's own meeting notification so both parties can query upcoming meetings via RLS
  await supabase.rpc('send_notification', {
    p_user_id: userId,
    p_type: 'proposal_status_updated',
    p_title: 'Consultation Meeting Scheduled',
    p_message: `Consultation meeting scheduled for "${job.title}" on ${formattedDate} at ${formattedTime}.`,
    p_link: input.conversationId ? `/messages/${input.conversationId}` : '/client',
    p_metadata: meetingMetadata,
  });

  // 4. Optional isolated email dispatch
  let emailDelivery: MeetingEmailDeliveryReport = {
    freelancerEmailStatus: 'not_sent',
    clientEmailStatus: 'not_sent',
    details: 'Email dispatch not configured.',
  };

  if (options.emailDispatcher) {
    emailDelivery = await options.emailDispatcher({
      meetingId,
      proposalId: proposal.id,
      jobTitle: job.title,
      organizerId: userId,
      organizerEmail: options.organizerEmail,
      freelancerId: proposal.freelancer_id,
      topic: input.topic,
      formattedDate,
      formattedTime,
      timezone: input.timezone,
      durationMinutes: input.durationMinutes,
      platform: input.platform,
      meetingLink: input.meetingLink,
      notes: input.notes,
      conversationId: input.conversationId,
    });
  }

  return {
    success: true,
    meeting: {
      meetingId,
      proposalId: proposal.id,
      jobId: job.id,
      jobTitle: job.title,
      topic: input.topic,
      meetingDate: input.date,
      meetingTime: input.time,
      scheduledAtIso: dateCheck.iso,
      timezone: input.timezone ?? null,
      durationMinutes: input.durationMinutes,
      platform: input.platform,
      meetingLink: input.meetingLink ?? null,
      notes: input.notes ?? null,
      conversationId: input.conversationId ?? null,
      organizerId: userId,
      freelancerId: proposal.freelancer_id,
      organizer: profiles.get(userId) ?? null,
      freelancer: profiles.get(proposal.freelancer_id) ?? null,
      status: 'scheduled',
      createdAt: new Date().toISOString(),
    },
    proposalStatus: currentProposalStatus,
    notificationCreated,
    emailDelivery,
  };
}

/**
 * Retrieve details for a single scheduled meeting visible to the authenticated participant.
 */
export async function getMeetingDetailsWithClient(
  supabase: SupabaseClient,
  userId: string,
  meetingId: string
): Promise<{
  success: boolean;
  meeting?: ManagedMeeting;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return { success: false, error: 'Authentication required.', code: 'UNAUTHENTICATED' };
  }
  if (!meetingId || !UUID_REGEX.test(meetingId.trim())) {
    return { success: false, error: 'Invalid meeting ID.', code: 'VALIDATION_ERROR' };
  }

  const trimmedId = meetingId.trim();
  const { data: rows, error } = await supabase
    .from('notifications')
    .select('id, user_id, title, created_at, metadata')
    .eq('user_id', userId)
    .eq('title', 'Consultation Meeting Scheduled')
    .order('created_at', { ascending: false });

  if (error) {
    return { success: false, error: error.message, code: 'DATABASE_ERROR' };
  }

  const matched = ((rows || []) as RawMeetingNotificationRow[]).find(
    (r) => r.id === trimmedId || r.metadata?.meetingId === trimmedId
  );

  if (!matched) {
    return {
      success: false,
      error: 'Meeting not found or not accessible.',
      code: 'NOT_FOUND',
    };
  }

  const meta = matched.metadata || {};
  const organizerId = typeof meta.organizerId === 'string' ? meta.organizerId : null;
  const freelancerId = typeof meta.freelancerId === 'string' ? meta.freelancerId : null;

  if (organizerId !== userId && freelancerId !== userId) {
    return {
      success: false,
      error: 'Unauthorized: you are not a participant in this meeting.',
      code: 'FORBIDDEN',
    };
  }

  const profiles = await getPublicProfilesMap(supabase, [organizerId, freelancerId]);
  const meeting = mapNotificationToMeeting(matched, profiles);
  if (!meeting) {
    return { success: false, error: 'Meeting record is incomplete.', code: 'NOT_FOUND' };
  }

  return { success: true, meeting };
}

/**
 * List upcoming scheduled meetings involving the authenticated user, sorted chronologically.
 */
export async function getUpcomingMeetingsWithClient(
  supabase: SupabaseClient,
  userId: string,
  params: Partial<GetUpcomingMeetingsParams> = {}
): Promise<{
  success: boolean;
  meetings: ManagedMeeting[];
  total: number;
  page: number;
  limit: number;
  error?: string;
  code?: string;
}> {
  if (!userId) {
    return {
      success: false,
      meetings: [],
      total: 0,
      page: 1,
      limit: 20,
      error: 'Authentication required.',
      code: 'UNAUTHENTICATED',
    };
  }

  const parsed = GetUpcomingMeetingsParamsSchema.safeParse(params);
  if (!parsed.success) {
    return {
      success: false,
      meetings: [],
      total: 0,
      page: 1,
      limit: 20,
      error: parsed.error.issues.map((i) => i.message).join(' '),
      code: 'VALIDATION_ERROR',
    };
  }

  const { fromDate, toDate, page, limit } = parsed.data;
  const { data: rows, error } = await supabase
    .from('notifications')
    .select('id, user_id, title, created_at, metadata')
    .eq('user_id', userId)
    .eq('title', 'Consultation Meeting Scheduled')
    .order('created_at', { ascending: false });

  if (error) {
    return {
      success: false,
      meetings: [],
      total: 0,
      page,
      limit,
      error: error.message,
      code: 'DATABASE_ERROR',
    };
  }

  const typedRows = (rows || []) as RawMeetingNotificationRow[];
  const userIds = new Set<string>();
  for (const r of typedRows) {
    if (typeof r.metadata?.organizerId === 'string') userIds.add(r.metadata.organizerId);
    if (typeof r.metadata?.freelancerId === 'string') userIds.add(r.metadata.freelancerId);
  }
  const profiles = await getPublicProfilesMap(supabase, Array.from(userIds));

  const nowMs = Date.now();
  const seenMeetingIds = new Set<string>();
  const meetings: ManagedMeeting[] = [];

  for (const r of typedRows) {
    const m = mapNotificationToMeeting(r, profiles);
    if (!m) continue;
    if (seenMeetingIds.has(m.meetingId)) continue;
    seenMeetingIds.add(m.meetingId);

    const meetingMs = new Date(m.scheduledAtIso).getTime();
    if (Number.isNaN(meetingMs) || meetingMs < nowMs) continue;

    if (fromDate && m.meetingDate < fromDate) continue;
    if (toDate && m.meetingDate > toDate) continue;

    meetings.push(m);
  }

  meetings.sort((a, b) => a.scheduledAtIso.localeCompare(b.scheduledAtIso));

  const total = meetings.length;
  const start = (page - 1) * limit;
  const paged = meetings.slice(start, start + limit);

  return {
    success: true,
    meetings: paged,
    total,
    page,
    limit,
  };
}
