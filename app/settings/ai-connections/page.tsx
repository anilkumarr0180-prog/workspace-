import React, { Suspense } from 'react';
import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import { Loader2 } from 'lucide-react';
import { createClient } from '@/lib/supabase/server';
import { getAiConnectionsState } from '@/lib/actions/ai-connections';
import SettingsNav from '@/components/settings/settings-nav';
import AiConnectionsClient from '@/components/settings/ai-connections-client';

async function AiConnectionsContent() {
  await connection();
  const supabase = await createClient();
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser();

  if (error || !user) {
    redirect('/login?redirect=/settings/ai-connections');
  }

  const initialState = await getAiConnectionsState();
  return <AiConnectionsClient initialState={initialState} />;
}

export default function AiConnectionsPage() {
  return (
    <div className="min-h-screen bg-slate-50 py-8 sm:py-12">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8">
        <SettingsNav />
        <Suspense
          fallback={
            <div className="bg-white rounded-2xl border border-slate-200 p-12 flex flex-col items-center justify-center gap-3 text-slate-500">
              <Loader2 className="w-6 h-6 animate-spin text-[#14a800]" />
              <p className="text-sm font-medium">Loading AI Connections...</p>
            </div>
          }
        >
          <AiConnectionsContent />
        </Suspense>
      </div>
    </div>
  );
}
