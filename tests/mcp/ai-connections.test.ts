import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveMcpEndpoint,
  isChatGptOAuthClient,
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
