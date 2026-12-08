'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  Bot,
  Sparkles,
  Cpu,
  MessageSquare,
  CheckCircle2,
  Clock,
  AlertCircle,
  Copy,
  Check,
  ExternalLink,
  RefreshCw,
  ShieldCheck,
  Unplug,
  Loader2,
  Wrench,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import {
  getAiConnectionsState,
  revokeAiConnectionGrant,
} from '@/lib/actions/ai-connections';
import type {
  AiConnectionsState,
  AiConnectionStatus,
} from '@/lib/mcp/ai-connections-helpers';

interface AiConnectionsClientProps {
  initialState: AiConnectionsState;
}

interface FutureProvider {
  id: string;
  name: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}

const FUTURE_PROVIDERS: FutureProvider[] = [
  {
    id: 'google-gemini',
    name: 'Google Gemini',
    description:
      'Connect Workspace with Google Gemini extensions and agentic workflows.',
    icon: Sparkles,
  },
  {
    id: 'openai-api',
    name: 'OpenAI API',
    description:
      'Use Workspace tools directly inside custom OpenAI Responses & Agents SDK apps.',
    icon: Cpu,
  },
];

const STATUS_BADGE: Record<
  AiConnectionStatus,
  { label: string; className: string; icon: React.ComponentType<{ className?: string }> }
> = {
  not_connected: {
    label: 'Not Connected',
    className: 'bg-slate-100 text-slate-700 border-slate-200',
    icon: Unplug,
  },
  pending: {
    label: 'Connection Pending',
    className: 'bg-amber-50 text-amber-800 border-amber-200',
    icon: Clock,
  },
  connected: {
    label: 'Connected',
    className: 'bg-emerald-50 text-[#108a00] border-emerald-200',
    icon: CheckCircle2,
  },
  error: {
    label: 'Connection Error',
    className: 'bg-red-50 text-red-700 border-red-200',
    icon: AlertCircle,
  },
};

export default function AiConnectionsClient({
  initialState,
}: AiConnectionsClientProps) {
  const [state, setState] = useState<AiConnectionsState>(initialState);
  const [pendingFlow, setPendingFlow] = useState<{
    chatgpt: boolean;
    claude: boolean;
  }>({ chatgpt: false, claude: false });
  const [setupOpen, setSetupOpen] = useState<{
    chatgpt: boolean;
    claude: boolean;
  }>({
    chatgpt: initialState.chatgptStatus !== 'connected',
    claude: initialState.claudeStatus !== 'connected',
  });
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const anyPending = pendingFlow.chatgpt || pendingFlow.claude;

  const refreshState = useCallback(async () => {
    setRefreshing(true);
    setActionError(null);
    try {
      const latest = await getAiConnectionsState();
      setState(latest);
      setPendingFlow((prev) => ({
        chatgpt: latest.chatgptStatus === 'connected' ? false : prev.chatgpt,
        claude: latest.claudeStatus === 'connected' ? false : prev.claude,
      }));
    } catch {
      setActionError('Unable to refresh connection status. Please try again.');
    } finally {
      setRefreshing(false);
    }
  }, []);

  // Re-verify OAuth grants in real time while a connection flow is in progress
  useEffect(() => {
    if (!anyPending) return;
    const onFocus = () => {
      void refreshState();
    };
    window.addEventListener('focus', onFocus);

    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshState();
      }
    }, 4000);

    return () => {
      window.removeEventListener('focus', onFocus);
      window.clearInterval(interval);
    };
  }, [anyPending, refreshState]);

  const resolveEffectiveStatus = (
    status: AiConnectionStatus,
    isPending: boolean
  ): AiConnectionStatus =>
    status === 'connected'
      ? 'connected'
      : status === 'error'
      ? 'error'
      : isPending
      ? 'pending'
      : 'not_connected';

  const handleCopyEndpoint = async (providerId: string) => {
    try {
      await navigator.clipboard.writeText(state.mcpEndpoint);
      setCopiedId(providerId);
      setTimeout(() => setCopiedId((cur) => (cur === providerId ? null : cur)), 2500);
    } catch {
      setActionError('Could not copy to clipboard. Please copy the URL manually.');
    }
  };

  const handleOpenProvider = (
    providerId: 'chatgpt' | 'claude',
    url: string,
    currentStatus: AiConnectionStatus
  ) => {
    setSetupOpen((prev) => ({ ...prev, [providerId]: true }));
    setActionError(null);
    if (currentStatus === 'not_connected' || currentStatus === 'pending') {
      setPendingFlow((prev) => ({ ...prev, [providerId]: true }));
    }
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleDisconnect = async (clientId: string) => {
    if (!clientId || disconnecting) return;
    setDisconnecting(true);
    setActionError(null);
    try {
      const res = await revokeAiConnectionGrant(clientId);
      if (!res.success) {
        setActionError(res.error || 'Failed to disconnect OAuth application.');
        return;
      }
      setPendingFlow({ chatgpt: false, claude: false });
      await refreshState();
    } catch {
      setActionError('Network error while disconnecting. Please try again.');
    } finally {
      setDisconnecting(false);
    }
  };

  const providers = [
    {
      id: 'chatgpt' as const,
      name: 'ChatGPT',
      description:
        'Connect your existing ChatGPT account to access Workspace through AI-powered conversations.',
      launchLabel: 'Open ChatGPT',
      connectLabel: 'Connect ChatGPT',
      launchUrl: 'https://chatgpt.com',
      icon: Bot,
      status: resolveEffectiveStatus(state.chatgptStatus, pendingFlow.chatgpt),
      grant: state.chatgptGrant,
      requirement:
        'You need a ChatGPT plan and account with custom MCP app / developer connector support enabled.',
      steps: [
        <>
          Copy the Workspace MCP endpoint above and click{' '}
          <strong>Open ChatGPT</strong>.
        </>,
        <>
          In ChatGPT, open <strong>Settings → Apps &amp; Connectors</strong>{' '}
          (or <strong>Custom MCP / Developer Connectors</strong>) and create a
          new custom MCP app.
        </>,
        <>
          Paste{' '}
          <code className="px-1.5 py-0.5 rounded bg-slate-100 font-mono text-xs">
            {state.mcpEndpoint}
          </code>{' '}
          as the MCP server URL and select <strong>OAuth</strong> authentication.
        </>,
        <>
          When redirected to Workspace, sign in and click{' '}
          <strong>Approve access</strong> on the OAuth consent screen.
        </>,
        <>
          Return here and click <strong>Refresh Status</strong> to verify your
          active connection and available read-only tools.
        </>,
      ],
    },
    {
      id: 'claude' as const,
      name: 'Claude',
      description:
        'Connect Anthropic Claude (claude.ai & Claude Desktop) to access Workspace through a remote MCP custom connector.',
      launchLabel: 'Open Claude',
      connectLabel: 'Connect Claude',
      launchUrl: 'https://claude.ai/settings/connectors',
      icon: MessageSquare,
      status: resolveEffectiveStatus(state.claudeStatus, pendingFlow.claude),
      grant: state.claudeGrant,
      requirement:
        'You need a Claude plan with custom remote MCP connectors enabled (Pro, Max, Team, or Enterprise).',
      steps: [
        <>
          Copy the Workspace MCP endpoint above and click{' '}
          <strong>Open Claude</strong>.
        </>,
        <>
          In Claude, open <strong>Settings → Connectors</strong> and click{' '}
          <strong>Add custom connector</strong>.
        </>,
        <>
          Enter <strong>Workspace</strong> as the name and paste{' '}
          <code className="px-1.5 py-0.5 rounded bg-slate-100 font-mono text-xs">
            {state.mcpEndpoint}
          </code>{' '}
          as the remote MCP server URL (Dynamic Client Registration + PKCE are
          handled automatically).
        </>,
        <>
          Click <strong>Connect</strong>, sign in to Workspace when redirected,
          and click <strong>Approve access</strong> on the OAuth consent screen.
        </>,
        <>
          Return here and click <strong>Refresh Status</strong> to confirm your
          active Claude OAuth grant and read-only tools.
        </>,
      ],
    },
  ];

  return (
    <div className="space-y-8">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <h1 className="text-2xl sm:text-3xl font-bold text-slate-900 tracking-tight">
            AI Connections
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Connect supported AI assistants to your Workspace account using secure
            OAuth 2.1 authorization and the Model Context Protocol (MCP).
          </p>
        </div>

        <button
          type="button"
          onClick={() => void refreshState()}
          disabled={refreshing}
          className="inline-flex items-center justify-center gap-2 px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold transition-colors disabled:opacity-60 cursor-pointer self-start sm:self-auto"
        >
          <RefreshCw className={`w-4 h-4 ${refreshing ? 'animate-spin' : ''}`} />
          <span>{refreshing ? 'Checking...' : 'Refresh Status'}</span>
        </button>
      </div>

      {/* Error Alert */}
      {(state.errorMessage || actionError) && (
        <div
          role="alert"
          className="p-4 rounded-2xl bg-red-50 border border-red-200 text-sm text-red-800 flex items-start gap-3"
        >
          <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div className="flex-1">
            <p className="font-semibold text-red-900">Connection Verification Notice</p>
            <p className="mt-0.5">{actionError || state.errorMessage}</p>
          </div>
        </div>
      )}

      {/* Primary Providers: ChatGPT & Claude */}
      {providers.map((provider) => {
        const badge = STATUS_BADGE[provider.status];
        const BadgeIcon = badge.icon;
        const ProviderIcon = provider.icon;
        const isSetupOpen = setupOpen[provider.id];
        const isCopied = copiedId === provider.id;

        return (
          <section
            key={provider.id}
            aria-labelledby={`${provider.id}-provider-heading`}
            className="bg-white rounded-2xl border border-slate-200 shadow-2xs overflow-hidden"
          >
            <div className="p-6 sm:p-8 flex flex-col md:flex-row md:items-center md:justify-between gap-5 border-b border-slate-100">
              <div className="flex items-start gap-4">
                <div className="w-12 h-12 rounded-2xl bg-[#14a800]/10 border border-[#14a800]/20 flex items-center justify-center text-[#14a800] shrink-0">
                  <ProviderIcon className="w-6 h-6" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    <h2
                      id={`${provider.id}-provider-heading`}
                      className="text-lg font-bold text-slate-900"
                    >
                      {provider.name}
                    </h2>
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-semibold border ${badge.className}`}
                    >
                      <BadgeIcon className="w-3.5 h-3.5" />
                      {badge.label}
                    </span>
                  </div>
                  <p className="mt-1 text-sm text-slate-600 leading-relaxed max-w-2xl">
                    {provider.description}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 shrink-0">
                {provider.status === 'connected' && provider.grant ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setSetupOpen((prev) => ({
                          ...prev,
                          [provider.id]: !prev[provider.id],
                        }))
                      }
                      className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-sm font-semibold transition-colors cursor-pointer"
                    >
                      <span>Setup Details</span>
                      {isSetupOpen ? (
                        <ChevronUp className="w-4 h-4" />
                      ) : (
                        <ChevronDown className="w-4 h-4" />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        void handleDisconnect(provider.grant!.clientId)
                      }
                      disabled={disconnecting}
                      className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl border border-red-200 bg-red-50 hover:bg-red-100 text-red-700 text-sm font-semibold transition-colors disabled:opacity-60 cursor-pointer"
                    >
                      {disconnecting ? (
                        <Loader2 className="w-4 h-4 animate-spin" />
                      ) : (
                        <Unplug className="w-4 h-4" />
                      )}
                      <span>Disconnect</span>
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    onClick={() =>
                      handleOpenProvider(
                        provider.id,
                        provider.launchUrl,
                        provider.status
                      )
                    }
                    className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-full bg-[#14a800] hover:bg-[#108a00] text-white text-sm font-semibold transition-colors shadow-2xs cursor-pointer"
                  >
                    <ProviderIcon className="w-4 h-4" />
                    <span>{provider.connectLabel}</span>
                  </button>
                )}
              </div>
            </div>

            {/* Verified Connected Details & Available Tools */}
            {provider.status === 'connected' && provider.grant && (
              <div className="p-6 sm:p-8 bg-emerald-50/40 border-b border-slate-100 space-y-5">
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-xs text-slate-600">
                  <div className="flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-[#14a800]" />
                    <span>
                      Verified OAuth grant for{' '}
                      <strong className="text-slate-900">
                        {provider.grant.clientName}
                      </strong>
                    </span>
                  </div>
                  <span>
                    Authorized{' '}
                    {new Date(provider.grant.grantedAt).toLocaleDateString(
                      undefined,
                      { year: 'numeric', month: 'short', day: 'numeric' }
                    )}
                  </span>
                </div>

                {provider.grant.scopes.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-xs font-medium text-slate-500 mr-1">
                      Granted scopes:
                    </span>
                    {provider.grant.scopes.map((scope) => (
                      <span
                        key={scope}
                        className="px-2 py-0.5 rounded-md bg-white border border-emerald-200 text-[11px] font-mono text-emerald-800"
                      >
                        {scope}
                      </span>
                    ))}
                  </div>
                )}

                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 flex items-center gap-1.5 mb-3">
                    <Wrench className="w-3.5 h-3.5" />
                    Available Read-Only Workspace Tools ({state.tools.length})
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {state.tools.map((tool) => (
                      <div
                        key={tool.name}
                        className="p-3 rounded-xl bg-white border border-slate-200/80"
                      >
                        <code className="text-xs font-mono font-semibold text-[#108a00]">
                          {tool.name}
                        </code>
                        <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                          {tool.description}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Custom Remote MCP Connection Flow */}
            {isSetupOpen && (
              <div className="p-6 sm:p-8 space-y-6 bg-slate-50/50">
                <div className="space-y-2">
                  <h3 className="text-sm font-bold text-slate-900">
                    How {provider.name} Connects to Workspace
                  </h3>
                  <p className="text-sm text-slate-600 leading-relaxed">
                    {provider.name} connects to your Workspace account through its
                    custom <strong>Model Context Protocol (MCP)</strong>{' '}
                    integration. Authorization uses our existing{' '}
                    <strong>OAuth 2.1 + PKCE</strong> flow—Workspace never asks
                    for or collects your {provider.name} password or API keys.
                  </p>
                  <p className="text-xs text-amber-800 bg-amber-50 border border-amber-200/80 rounded-xl px-3.5 py-2.5">
                    <strong>Requirement:</strong> {provider.requirement}
                  </p>
                </div>

                {/* Deployed MCP Endpoint */}
                <div>
                  <label
                    htmlFor={`workspace-mcp-endpoint-${provider.id}`}
                    className="block text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2"
                  >
                    Workspace MCP Endpoint
                  </label>
                  <div className="flex flex-col sm:flex-row gap-2.5">
                    <input
                      id={`workspace-mcp-endpoint-${provider.id}`}
                      type="text"
                      readOnly
                      value={state.mcpEndpoint}
                      className="flex-1 h-11 px-3.5 rounded-xl border border-slate-300 bg-white text-slate-900 font-mono text-xs sm:text-sm focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void handleCopyEndpoint(provider.id)}
                      className="inline-flex items-center justify-center gap-2 h-11 px-4 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-800 text-sm font-semibold transition-colors cursor-pointer shrink-0"
                    >
                      {isCopied ? (
                        <>
                          <Check className="w-4 h-4 text-[#14a800]" />
                          <span className="text-[#108a00]">Copied</span>
                        </>
                      ) : (
                        <>
                          <Copy className="w-4 h-4" />
                          <span>Copy Endpoint</span>
                        </>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        handleOpenProvider(
                          provider.id,
                          provider.launchUrl,
                          provider.status
                        )
                      }
                      className="inline-flex items-center justify-center gap-2 h-11 px-5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold transition-colors cursor-pointer shrink-0"
                    >
                      <span>{provider.launchLabel}</span>
                      <ExternalLink className="w-4 h-4" />
                    </button>
                  </div>
                </div>

                {/* Step-by-step Instructions */}
                <div className="rounded-xl bg-white border border-slate-200 p-5">
                  <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-3">
                    Setup Steps in {provider.name}
                  </h4>
                  <ol className="space-y-2.5 text-sm text-slate-700 list-decimal list-inside">
                    {provider.steps.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ol>
                </div>
              </div>
            )}
          </section>
        );
      })}

      {/* Other Verified OAuth Grants (if any custom-named MCP client was authorized) */}
      {state.otherGrants.length > 0 && (
        <section className="bg-white rounded-2xl border border-slate-200 p-6">
          <h2 className="text-sm font-bold text-slate-900 mb-3">
            Other Authorized OAuth Applications
          </h2>
          <p className="text-xs text-slate-500 mb-4">
            If you registered your ChatGPT connector under a custom app name, it
            appears below with its verified OAuth grant.
          </p>
          <div className="space-y-2.5">
            {state.otherGrants.map((grant) => (
              <div
                key={grant.clientId}
                className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 p-3.5 rounded-xl bg-slate-50 border border-slate-200/80"
              >
                <div>
                  <div className="text-sm font-semibold text-slate-900">
                    {grant.clientName}
                  </div>
                  <div className="text-xs text-slate-500">
                    Scopes: {grant.scopes.join(', ') || 'openid'} · Authorized{' '}
                    {new Date(grant.grantedAt).toLocaleDateString()}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDisconnect(grant.clientId)}
                  disabled={disconnecting}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-red-700 text-xs font-semibold transition-colors cursor-pointer self-start sm:self-auto"
                >
                  <Unplug className="w-3.5 h-3.5" />
                  <span>Revoke</span>
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Future Providers */}
      <section aria-labelledby="future-providers-heading" className="space-y-4">
        <div>
          <h2
            id="future-providers-heading"
            className="text-lg font-bold text-slate-900"
          >
            Upcoming AI Providers
          </h2>
          <p className="text-sm text-slate-500">
            Additional integrations are planned on our shared MCP and OAuth
            architecture.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {FUTURE_PROVIDERS.map((provider) => {
            const Icon = provider.icon;
            return (
              <div
                key={provider.id}
                className="bg-white rounded-2xl border border-slate-200 p-5 flex flex-col justify-between gap-4 opacity-85"
              >
                <div>
                  <div className="flex items-center justify-between gap-2 mb-3">
                    <div className="w-10 h-10 rounded-xl bg-slate-100 border border-slate-200 flex items-center justify-center text-slate-600">
                      <Icon className="w-5 h-5" />
                    </div>
                    <span className="px-2.5 py-0.5 rounded-full text-xs font-semibold bg-slate-100 text-slate-600 border border-slate-200">
                      Coming Soon
                    </span>
                  </div>
                  <h3 className="text-base font-bold text-slate-900">
                    {provider.name}
                  </h3>
                  <p className="mt-1 text-xs text-slate-600 leading-relaxed">
                    {provider.description}
                  </p>
                </div>
              </div>
            );
          })}
        </div>
      </section>
    </div>
  );
}
