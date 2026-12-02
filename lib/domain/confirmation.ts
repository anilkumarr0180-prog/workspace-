/**
 * Server-enforced Confirmation-Intent Workflow for future consequential MCP write tools.
 *
 * Phase 1 exposes read-only tools only. Before any Tier 3 consequential write tool
 * (e.g. create_contract_offer, accept_contract_offer, approve_and_release_milestone,
 * approve_timesheet) is enabled in later phases, it must NOT rely on a client-supplied
 * `confirm: true` boolean alone. Instead:
 *
 * 1. Prepare step: Server validates authorization & target state, hashes the exact
 *    canonical action payload, and mints a short-lived, single-use `intentId` bound to
 *    `(userId, oauthClientId, toolName, payloadHash, expiresAt)` persisted server-side.
 * 2. User review: The AI assistant presents the server-rendered summary + `intentId`
 *    (or Workspace deep-link) to the user for explicit approval.
 * 3. Execute step: The tool receives `intentId`, atomically consumes it (single-use,
 *    unexpired, matching `userId`, `oauthClientId`, `toolName`, and `payloadHash`),
 *    and records the execution in `mcp_audit_logs`.
 */

export type ConsequentialToolName =
  | 'create_job'
  | 'submit_proposal'
  | 'create_contract_offer'
  | 'accept_contract_offer'
  | 'approve_and_release_milestone'
  | 'approve_timesheet'
  | 'end_contract_and_review';

export interface ConfirmationIntent {
  intentId: string;
  userId: string;
  oauthClientId: string | null;
  toolName: ConsequentialToolName;
  payloadHash: string;
  summary: string;
  expiresAt: string;
  consumedAt: string | null;
}

export interface CreateConfirmationIntentInput {
  userId: string;
  oauthClientId: string | null;
  toolName: ConsequentialToolName;
  payloadHash: string;
  summary: string;
  ttlSeconds?: number;
}

export interface ConsumeConfirmationIntentInput {
  intentId: string;
  userId: string;
  oauthClientId: string | null;
  toolName: ConsequentialToolName;
  payloadHash: string;
}

export interface ConfirmationIntentStore {
  createIntent(input: CreateConfirmationIntentInput): Promise<ConfirmationIntent>;
  consumeIntent(
    input: ConsumeConfirmationIntentInput
  ): Promise<{ valid: true; intent: ConfirmationIntent } | { valid: false; reason: string }>;
}
