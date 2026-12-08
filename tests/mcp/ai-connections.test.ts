import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveMcpEndpoint,
  isChatGptOAuthClient,
  isClaudeOAuthClient,
} from '../../lib/mcp/ai-connections-helpers.ts';

test('resolveMcpEndpoint prefers explicit MCP env vars and appends /mcp once', () => {
  assert.equal(
    resolveMcpEndpoint({} as NodeJS.ProcessEnv),
    'https://workspace-inky-six.vercel.app/mcp'
  );
  assert.equal(
    resolveMcpEndpoint({
      NEXT_PUBLIC_MCP_URL: 'https://workspace-inky-six.vercel.app/',
    } as unknown as NodeJS.ProcessEnv),
    'https://workspace-inky-six.vercel.app/mcp'
  );
  assert.equal(
    resolveMcpEndpoint({
      MCP_PUBLIC_URL: 'https://workspace-inky-six.vercel.app/mcp',
    } as unknown as NodeJS.ProcessEnv),
    'https://workspace-inky-six.vercel.app/mcp'
  );
});

test('isChatGptOAuthClient matches ChatGPT / OpenAI OAuth clients only', () => {
  assert.equal(isChatGptOAuthClient({ name: 'ChatGPT' }), true);
  assert.equal(
    isChatGptOAuthClient({ name: 'Custom App', uri: 'https://chatgpt.com' }),
    true
  );
  assert.equal(
    isChatGptOAuthClient({ name: 'OpenAI Connector', uri: 'https://openai.com' }),
    true
  );
  assert.equal(
    isChatGptOAuthClient({ name: 'Other Client', uri: 'https://example.com' }),
    false
  );
});

test('isClaudeOAuthClient matches Claude / Anthropic OAuth clients only', () => {
  assert.equal(isClaudeOAuthClient({ name: 'Claude' }), true);
  assert.equal(
    isClaudeOAuthClient({ name: 'Workspace', uri: 'https://claude.ai/api/mcp/auth_callback' }),
    true
  );
  assert.equal(
    isClaudeOAuthClient({ name: 'Workspace', uri: 'https://claude.com/api/mcp/auth_callback' }),
    true
  );
  assert.equal(
    isClaudeOAuthClient({ name: 'Anthropic Connector', uri: 'https://anthropic.com' }),
    true
  );
  assert.equal(
    isClaudeOAuthClient({ name: 'ChatGPT', uri: 'https://chatgpt.com' }),
    false
  );
});
