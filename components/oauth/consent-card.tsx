'use client';

import React, { useState } from 'react';
import {
  ShieldCheck,
  Lock,
  Globe,
  CheckCircle2,
  XCircle,
  Loader2,
  AlertCircle,
  Eye,
} from 'lucide-react';
import {
  approveOAuthConsent,
  denyOAuthConsent,
} from '@/lib/actions/oauth-consent';

interface ConsentCardProps {
  authorizationId: string;
  clientName: string;
  clientId: string;
  redirectHostname: string;
  userEmail: string;
  scopes: string[];
}

const SCOPE_LABELS: Record<string, { title: string; description: string }> = {
  openid: {
    title: 'Verify your identity',
    description: 'Confirm your Workspace user identifier via OpenID Connect.',
  },
  profile: {
    title: 'Basic profile details',
    description: 'Read your display name and basic account profile metadata.',
  },
  email: {
    title: 'Email address',
    description: 'View the email address associated with your Workspace account.',
  },
  offline_access: {
    title: 'Maintain connection',
    description: 'Refresh access tokens without prompting you on every session.',
  },
};

const READ_ONLY_MCP_TOOLS = [
  {
    name: 'get_my_account',
    summary: 'View your account status, active role mode, and company memberships',
  },
  {
    name: 'get_my_profile',
    summary: 'View your freelancer or client profile, skills, and bio',
  },
  {
    name: 'search_jobs',
    summary: 'Search published marketplace jobs',
  },
  {
    name: 'get_job_details',
    summary: 'Read details for a specific job and whether you have applied',
  },
  {
    name: 'get_my_contracts',
    summary: 'View contracts where you are the freelancer, client, or company member',
  },
];

export default function ConsentCard({
  authorizationId,
  clientName,
  clientId,
  redirectHostname,
  userEmail,
  scopes,
}: ConsentCardProps) {
  const [submitting, setSubmitting] = useState<'approve' | 'deny' | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleDecision = async (decision: 'approve' | 'deny') => {
    if (submitting) return;
    setSubmitting(decision);
    setErrorMessage(null);

    try {
      const res =
        decision === 'approve'
          ? await approveOAuthConsent(authorizationId)
          : await denyOAuthConsent(authorizationId);

      if (!res.success || !res.redirectUrl) {
        setErrorMessage(
          res.error || 'Could not process your authorization decision.'
        );
        setSubmitting(null);
        return;
      }

      window.location.assign(res.redirectUrl);
    } catch {
      setErrorMessage('An unexpected network error occurred. Please try again.');
      setSubmitting(null);
    }
  };

  return (
    <div className="w-full max-w-xl bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="px-6 py-6 sm:px-8 border-b border-slate-100 bg-slate-50/60">
        <div className="flex items-center gap-3 mb-3">
          <div className="w-11 h-11 rounded-xl bg-[#14a800]/10 border border-[#14a800]/20 flex items-center justify-center text-[#14a800]">
            <ShieldCheck className="w-6 h-6" />
          </div>
          <div>
            <p className="text-xs font-semibold uppercase tracking-wider text-[#14a800]">
              Workspace OAuth 2.1 Authorization
            </p>
            <h1 className="text-xl font-bold text-slate-900">
              Authorize {clientName}
            </h1>
          </div>
        </div>
        <p className="text-sm text-slate-600 leading-relaxed">
          <strong className="text-slate-900">{clientName}</strong> is requesting
          permission to connect to your Workspace account via the Model Context
          Protocol (MCP).
        </p>
      </div>

      <div className="px-6 py-6 sm:px-8 space-y-6">
        {errorMessage && (
          <div
            role="alert"
            className="flex items-start gap-2.5 p-3.5 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800"
          >
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-red-600" />
            <span>{errorMessage}</span>
          </div>
        )}

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
            <span className="text-xs font-medium text-slate-500 block mb-1">
              Signed-in Account
            </span>
            <span className="font-semibold text-slate-900 break-all">
              {userEmail}
            </span>
          </div>

          <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200/80">
            <span className="text-xs font-medium text-slate-500 flex items-center gap-1 mb-1">
              <Globe className="w-3.5 h-3.5" />
              Callback Domain
            </span>
            <span className="font-semibold text-slate-900 break-all">
              {redirectHostname}
            </span>
          </div>
        </div>

        <div className="text-xs text-slate-500 flex items-center gap-1.5 px-1">
          <Lock className="w-3.5 h-3.5 text-slate-400 shrink-0" />
          <span>
            Client ID: <code className="font-mono text-slate-700">{clientId}</code>
          </span>
        </div>

        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2.5">
            Requested OAuth Scopes
          </h2>
          <ul className="space-y-2">
            {scopes.map((scope) => {
              const info = SCOPE_LABELS[scope] || {
                title: scope,
                description: `Standard OAuth scope "${scope}"`,
              };
              return (
                <li
                  key={scope}
                  className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200/80 bg-white"
                >
                  <CheckCircle2 className="w-4 h-4 text-[#14a800] shrink-0 mt-0.5" />
                  <div className="text-sm">
                    <span className="font-semibold text-slate-900">
                      {info.title}
                    </span>{' '}
                    <span className="text-xs font-mono text-slate-400">
                      ({scope})
                    </span>
                    <p className="text-xs text-slate-600 mt-0.5">
                      {info.description}
                    </p>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        <div className="rounded-xl border border-emerald-200 bg-emerald-50/50 p-4">
          <div className="flex items-center gap-2 mb-2">
            <Eye className="w-4 h-4 text-emerald-700" />
            <h2 className="text-sm font-semibold text-emerald-950">
              Read-Only Workspace MCP Access
            </h2>
          </div>
          <p className="text-xs text-emerald-900/80 mb-3 leading-relaxed">
            Once connected, <strong className="font-semibold">{clientName}</strong>{' '}
            can read information available to your Workspace account through
            these five read-only MCP tools (it cannot submit proposals, modify
            contracts, or initiate payments):
          </p>
          <ul className="space-y-1.5">
            {READ_ONLY_MCP_TOOLS.map((tool) => (
              <li key={tool.name} className="text-xs text-emerald-950 flex gap-2">
                <code className="font-mono font-semibold text-emerald-800 shrink-0">
                  {tool.name}
                </code>
                <span className="text-emerald-900/80">— {tool.summary}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="flex flex-col-reverse sm:flex-row gap-3 pt-2">
          <button
            type="button"
            disabled={submitting !== null}
            onClick={() => handleDecision('deny')}
            className="flex-1 inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl border border-slate-300 bg-white text-slate-700 font-semibold text-sm hover:bg-slate-50 disabled:opacity-60 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            {submitting === 'deny' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <XCircle className="w-4 h-4" />
            )}
            Deny access
          </button>

          <button
            type="button"
            disabled={submitting !== null}
            onClick={() => handleDecision('approve')}
            className="flex-1 inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl bg-[#14a800] hover:bg-[#108a00] text-white font-semibold text-sm shadow-sm disabled:opacity-60 disabled:cursor-not-allowed transition-colors cursor-pointer"
          >
            {submitting === 'approve' ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <ShieldCheck className="w-4 h-4" />
            )}
            Approve access
          </button>
        </div>
      </div>
    </div>
  );
}

