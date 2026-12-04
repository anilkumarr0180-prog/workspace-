-- Track OAuth grant revocations so already-issued stateless JWT access tokens
-- are rejected immediately at /mcp in real time when a user clicks Disconnect/Revoke.

CREATE TABLE IF NOT EXISTS public.mcp_grant_revocations (
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  client_id uuid NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, client_id)
);

ALTER TABLE public.mcp_grant_revocations ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view their own MCP grant revocations"
  ON public.mcp_grant_revocations;
CREATE POLICY "Users can view their own MCP grant revocations"
  ON public.mcp_grant_revocations
  FOR SELECT
  TO authenticated
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can insert their own MCP grant revocations"
  ON public.mcp_grant_revocations;
CREATE POLICY "Users can insert their own MCP grant revocations"
  ON public.mcp_grant_revocations
  FOR INSERT
  TO authenticated
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update their own MCP grant revocations"
  ON public.mcp_grant_revocations;
CREATE POLICY "Users can update their own MCP grant revocations"
  ON public.mcp_grant_revocations
  FOR UPDATE
  TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete their own MCP grant revocations"
  ON public.mcp_grant_revocations;
CREATE POLICY "Users can delete their own MCP grant revocations"
  ON public.mcp_grant_revocations
  FOR DELETE
  TO authenticated
  USING (auth.uid() = user_id);
