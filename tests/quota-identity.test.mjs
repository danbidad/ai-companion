import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

import { createCommandCodeQuotaProvider } from '../src/adapters/acp/command-code-quota.mjs';
import { createClaudeAdapter } from '../src/adapters/claude/index.mjs';
import { renderQuotaReport } from '../src/cli/format.mjs';
import { getAgentQuotaSummary } from '../src/core/account-router.mjs';
import { createMcpServer } from '../src/mcp/server.mjs';

async function temporaryHome(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'aic-quota-identity-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('Command Code quota uses the trimmed username, falls back to email, and omits missing identity', async t => {
  const home = await temporaryHome(t);
  const provider = createCommandCodeQuotaProvider(async () =>
    Response.json({ windowLimits: { limited: false } }));
  for (const [auth, expected] of [
    [{ userName: '  code-user ', email: 'fallback@example.test' }, 'code-user'],
    [{ userName: '  ', email: ' fallback@example.test ' }, 'fallback@example.test'],
    [{}, undefined]
  ]) {
    await writeFile(path.join(home, 'auth.json'), JSON.stringify({ apiKey: 'fixture', ...auth }));
    const usage = await provider.readAccountUsage({ alias: 'work', home });
    assert.equal(usage.identity, expected);
    assert.equal(Object.hasOwn(usage, 'identity'), expected !== undefined);
  }
});

test('Claude quota summary and MCP JSON preserve the alias and emit the profile email when available', async t => {
  const home = await temporaryHome(t);
  await writeFile(path.join(home, '.claude.json'), JSON.stringify({
    oauthAccount: { emailAddress: ' claude@example.test ' }
  }));
  const quota = await getAgentQuotaSummary({
    agentId: 'claude', adapter: createClaudeAdapter(), homeDir: home,
    accounts: { profile: { home }, missing: { home: path.join(home, 'missing') } }
  });
  const serialized = JSON.parse(JSON.stringify(quota));
  const byAlias = Object.fromEntries(serialized.accounts.map(item => [item.account, item]));
  assert.equal(byAlias.profile.identity, 'claude@example.test');
  assert.equal(Object.hasOwn(byAlias.missing, 'identity'), false);

  const server = createMcpServer({ getQuota: async () => [quota] });
  const response = await server.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'get_quota', arguments: { agent: 'claude' } }
  });
  assert.deepEqual(JSON.parse(response.result.content[0].text), { quotas: [serialized] });
});

test('CLI quota summary and model group tables display alias and distinct identity', () => {
  const report = renderQuotaReport([{
    agentId: 'agy', warnings: [], accounts: [
      { account: 'work', identity: 'agy@example.test', source: 'cli', groups: [{ name: 'Gemini' }] },
      { account: 'same', identity: 'same', source: 'cli' },
      { account: 'missing', source: 'cli' }
    ]
  }]);
  assert.equal(report.match(/work \(agy@example\.test\)/g)?.length, 2);
  assert.match(report, /^ACCOUNT\s+5H LEFT\s+WEEKLY LEFT\s+RUNNING\s+PENDING$/m);
  assert.doesNotMatch(report, /\bSOURCE\b|\bcli\b/);
  assert.match(report, /^same +/m);
  assert.match(report, /^missing +/m);
  assert.doesNotMatch(report, /same \(same\)|missing \(/);
});

test('web quota dialog renders a distinct identity as text in the account title', async () => {
  const html = await readFile(new URL('../assets/ui/index.html', import.meta.url), 'utf8');
  const renderer = html.match(/function showQuota\(payload\) \{[\s\S]*?(?=\n    let quotaRequest)/)?.[0];
  assert.ok(renderer);
  const titles = [];
  const content = { childElementCount: 1, replaceChildren() {}, append() {} };
  const showQuota = vm.runInNewContext(renderer + '\nshowQuota', {
    $: () => content,
    node(tag, text) {
      if (tag === 'dt') titles.push(text);
      return { append() {} };
    }
  });
  showQuota([{ agentId: 'agy', accounts: [
    { account: 'work', identity: 'agy@example.test' },
    { account: 'same', identity: 'same' },
    { alias: 'missing' }
  ] }]);
  assert.deepEqual(titles.filter((_, index) => index % 3 === 0), ['work (agy@example.test)', 'same', 'missing']);
});
