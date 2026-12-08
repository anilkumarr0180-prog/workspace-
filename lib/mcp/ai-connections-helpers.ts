export type AiConnectionStatus =
  | 'not_connected'
  | 'pending'
  | 'connected'
  | 'error';

export interface VerifiedOAuthGrant {
  clientId: string;
  clientName: string;
  clientUri: string | null;
  scopes: string[];
  grantedAt: string;
}

export interface WorkspaceMcpToolSummary {
  name: string;
  title: string;
  description: string;
}

export interface AiConnectionsState {
  authenticated: boolean;
  mcpEndpoint: string;
  chatgptStatus: AiConnectionStatus;
  chatgptGrant: VerifiedOAuthGrant | null;
  claudeStatus: AiConnectionStatus;
  claudeGrant: VerifiedOAuthGrant | null;
  otherGrants: VerifiedOAuthGrant[];
  tools: WorkspaceMcpToolSummary[];
  errorMessage: string | null;
}

const DEFAULT_PRODUCTION_MCP_BASE = 'https://workspace-inky-six.vercel.app';

export const WORKSPACE_READ_ONLY_TOOLS: WorkspaceMcpToolSummary[] = [
  {
    name: 'get_my_account',
    title: 'Get My Workspace Account',
    description:
      'View your account summary, active mode (freelancer or client), and company memberships.',
  },
  {
    name: 'get_my_profile',
    title: 'Get My Workspace Profile',
    description:
      'Read your freelancer or client profile details, hourly rate, skills, and bio.',
  },
  {
    name: 'search_jobs',
    title: 'Search Workspace Jobs',
    description:
      'Search published freelance jobs by keyword, category, project type, experience level, and budget.',
  },
  {
    name: 'get_job_details',
    title: 'Get Job Details',
    description:
      'Read full details for a specific Workspace job and whether you have already applied.',
  },
  {
    name: 'get_my_contracts',
    title: 'Get My Contracts',
    description:
      'View contracts where you are the freelancer, client, or company member.',
  },
];

export function resolveMcpEndpoint(env: NodeJS.ProcessEnv = process.env): string {
  const rawBase =
    env.NEXT_PUBLIC_MCP_URL?.trim() ||
    env.MCP_PUBLIC_URL?.trim() ||
    env.NEXT_PUBLIC_APP_URL?.trim() ||
    DEFAULT_PRODUCTION_MCP_BASE;

  const cleanBase = rawBase.replace(/\/+$/, '');
  return cleanBase.endsWith('/mcp') ? cleanBase : `${cleanBase}/mcp`;
}

export function isChatGptOAuthClient(client: {
  name?: string | null;
  uri?: string | null;
}): boolean {
  const name = (client.name || '').toLowerCase();
  const uri = (client.uri || '').toLowerCase();
  return (
    name.includes('chatgpt') ||
    name.includes('openai') ||
    uri.includes('chatgpt.com') ||
    uri.includes('openai.com')
  );
}

export function isClaudeOAuthClient(client: {
  name?: string | null;
  uri?: string | null;
}): boolean {
  const name = (client.name || '').toLowerCase();
  const uri = (client.uri || '').toLowerCase();
  return (
    name.includes('claude') ||
    name.includes('anthropic') ||
    uri.includes('claude.ai') ||
    uri.includes('claude.com') ||
    uri.includes('anthropic.com')
  );
}
