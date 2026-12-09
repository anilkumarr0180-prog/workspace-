import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

/**
 * Server-enforced Confirmation-Intent Workflow for consequential MCP write tools.
 *
 * Never trusts a bare `confirm: true` boolean from an AI model. Instead:
 * 1. Prepare step: Server validates authorization & target state, hashes the exact
 *    canonical action payload, and mints a short-lived, single-use `confirmationToken`
 *    bound to `(userId, oauthClientId, toolName, payloadHash, expiresAt)`.
 * 2. User review: The AI assistant presents the server-rendered preview/summary
 *    to the user for explicit approval.
 * 3. Execute step: The tool receives `confirmationToken`, verifies its HMAC signature,
 *    expiration, `(userId, oauthClientId, toolName, payloadHash)` binding, and
 *    marks its nonce consumed to prevent duplicate/replay execution.
 */

export type ConsequentialToolName =
  | 'create_job'
  | 'update_job'
  | 'close_job'
  | 'submit_proposal'
  | 'withdraw_proposal'
  | 'reject_proposal'
  | 'create_contract_offer'
  | 'accept_contract_offer'
  | 'decline_contract_offer'
  | 'send_message'
  | 'edit_message'
  | 'delete_message'
  | 'schedule_meeting'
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

const EPHEMERAL_FALLBACK_KEY = randomUUID() + randomUUID();

function getConfirmationSigningKey(explicitSecret?: string): string {
  const secret =
    explicitSecret?.trim() ||
    process.env.MCP_CONFIRMATION_SECRET?.trim() ||
    process.env.VERCEL_PROJECT_ID?.trim();
  if (secret) return secret;
  return EPHEMERAL_FALLBACK_KEY;
}

function stableSortValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stableSortValue);
  }
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        sorted[key] = stableSortValue(v);
      }
    }
    return sorted;
  }
  return value;
}

export function computeCanonicalPayloadHash(payload: unknown): string {
  const canonical = JSON.stringify(stableSortValue(payload));
  return createHash('sha256').update(canonical).digest('hex');
}

interface SignedConfirmationClaims {
  jti: string;
  uid: string;
  cid: string | null;
  tool: ConsequentialToolName;
  hash: string;
  exp: number;
}

export class InMemoryConsumedTokenStore {
  private readonly consumed = new Map<string, number>();

  consumeOnce(jti: string, expMs: number): boolean {
    const now = Date.now();
    for (const [key, expiresAt] of this.consumed.entries()) {
      if (expiresAt <= now) {
        this.consumed.delete(key);
      }
    }
    if (this.consumed.has(jti)) {
      return false;
    }
    this.consumed.set(jti, expMs);
    return true;
  }
}

const defaultConsumedStore = new InMemoryConsumedTokenStore();

export function createSignedConfirmationToken(
  input: {
    userId: string;
    oauthClientId: string | null;
    toolName: ConsequentialToolName;
    payloadHash: string;
    ttlSeconds?: number;
  },
  secret?: string
): { token: string; expiresAt: string } {
  const ttlSeconds = input.ttlSeconds ?? 300;
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const claims: SignedConfirmationClaims = {
    jti: randomUUID(),
    uid: input.userId,
    cid: input.oauthClientId,
    tool: input.toolName,
    hash: input.payloadHash,
    exp,
  };
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const sig = createHmac('sha256', getConfirmationSigningKey(secret))
    .update(payloadB64)
    .digest('base64url');
  return {
    token: `${payloadB64}.${sig}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function verifyAndConsumeConfirmationToken(
  token: string,
  expected: {
    userId: string;
    oauthClientId: string | null;
    toolName: ConsequentialToolName;
    payloadHash: string;
  },
  options?: {
    secret?: string;
    consumedStore?: InMemoryConsumedTokenStore;
  }
): { valid: true } | { valid: false; reason: string } {
  const parts = token.trim().split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { valid: false, reason: 'Malformed confirmation token.' };
  }

  const [payloadB64, providedSig] = parts;
  const expectedSig = createHmac('sha256', getConfirmationSigningKey(options?.secret))
    .update(payloadB64)
    .digest('base64url');

  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { valid: false, reason: 'Invalid confirmation token signature.' };
  }

  let claims: SignedConfirmationClaims;
  try {
    claims = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8')
    ) as SignedConfirmationClaims;
  } catch {
    return { valid: false, reason: 'Invalid confirmation token payload.' };
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) {
    return { valid: false, reason: 'Confirmation token has expired. Please request a new preview.' };
  }

  if (
    claims.uid !== expected.userId ||
    claims.cid !== expected.oauthClientId ||
    claims.tool !== expected.toolName
  ) {
    return { valid: false, reason: 'Confirmation token does not match this user or tool.' };
  }

  if (claims.hash !== expected.payloadHash) {
    return {
      valid: false,
      reason: 'Job parameters changed after preview. Please generate a new confirmation preview.',
    };
  }

  const store = options?.consumedStore ?? defaultConsumedStore;
  if (!store.consumeOnce(claims.jti, claims.exp * 1000)) {
    return { valid: false, reason: 'Confirmation token has already been used.' };
  }

  return { valid: true };
}
