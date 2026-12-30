import { web } from '@e2e-dev/web';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';

const mode = process.env.BENCH_MODE;
const useModel = ['live', 'record', 'replay', 'judge'].includes(mode);
const local = createOpenAICompatible({
  name: 'local', baseURL: 'http://127.0.0.1:18741/v1',
  supportsStructuredOutputs: true,
});
export default {
  projectId: 'analyzer-checkout',
  tests: ['checkout.e2e.ts'],
  targets: [{ engine: web(), app: { url: process.env.SHOP_URL, identity: 'demo-checkout' } }],
  workers: 1, retries: 0, timeout: 90000, actionTimeout: 6000, trace: 'off',
  ...(useModel ? { agents: { default: { model: local.chatModel('qwen3-4b'), maxModelCalls: 5 } } } : {}),
  cache: { strict: mode === 'replay', mode: mode === 'record' ? 'read-write' : mode === 'replay' ? 'read-only' : 'off' },
};
