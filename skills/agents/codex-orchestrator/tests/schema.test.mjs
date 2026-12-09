import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  SCHEMA_PRESETS,
  resolveSchemaPath,
  loadSchema,
  validateStructuredOutput
} from '../scripts/schema-validator.mjs';
import { applyWorkerProtocol } from '../vendor/codex-companion/scripts/codex-companion.mjs';

const WRAPPER = fileURLToPath(new URL('../scripts/companion.mjs', import.meta.url));
const PROTOCOL_FILE = fileURLToPath(new URL('../references/worker-protocol.md', import.meta.url));

test('all preset schema files resolve, load, and enforce strict OpenAI Structured Outputs rules', () => {
  for (const preset of SCHEMA_PRESETS) {
    const resolved = resolveSchemaPath(preset);
    assert.equal(resolved.preset, preset);
    assert.equal(fs.existsSync(resolved.path), true);
    const schema = loadSchema(resolved.path);
    assert.equal(schema.type, 'object');
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual(
      [...schema.required].sort(),
      Object.keys(schema.properties).sort(),
      `preset ${preset} must require every top-level property`
    );
  }
});

test('resolveSchemaPath rejects missing presets or non-existent files with clear error', () => {
  assert.throws(() => resolveSchemaPath('does-not-exist-preset'), /Schema not found/);
  assert.throws(() => resolveSchemaPath(''), /Missing --schema value/);
});

test('validateStructuredOutput validates valid payloads, unwraps fenced JSON, and catches errors', () => {
  const codeChangeSchema = loadSchema(resolveSchemaPath('code-change').path);

  const validSample = {
    status: 'completed',
    summary: 'Updated parser and tests.',
    changed_files: ['src/parser.js'],
    verification: [{ command: 'npm test', exit_code: 0, summary: '12 passed' }],
    blockers: []
  };
  const ok = validateStructuredOutput(JSON.stringify(validSample), codeChangeSchema);
  assert.equal(ok.valid, true);
  assert.deepEqual(ok.parsed, validSample);

  const fenced = validateStructuredOutput(`\`\`\`json\n${JSON.stringify(validSample)}\n\`\`\``, codeChangeSchema);
  assert.equal(fenced.valid, true);
  assert.deepEqual(fenced.parsed, validSample);

  const badEnum = validateStructuredOutput(JSON.stringify({ ...validSample, status: 'unknown' }), codeChangeSchema);
  assert.equal(badEnum.valid, false);
  assert.match(badEnum.error, /\$\.status/);

  const missingField = validateStructuredOutput(JSON.stringify({ status: 'completed' }), codeChangeSchema);
  assert.equal(missingField.valid, false);
  assert.match(missingField.error, /missing required property/);

  const extraField = validateStructuredOutput(JSON.stringify({ ...validSample, extra: 1 }), codeChangeSchema);
  assert.equal(extraField.valid, false);
  assert.match(extraField.error, /additional property/);

  const invalidJson = validateStructuredOutput('not json at all', codeChangeSchema);
  assert.equal(invalidJson.valid, false);
  assert.match(invalidJson.error, /Invalid JSON output/);
});

test('applyWorkerProtocol injects protocol before start marker once and skips duplicates or resumes', () => {
  const prompt = '## Goal\nFix bug\n\n[시작하라]\n';
  const injected = applyWorkerProtocol(prompt, { isResume: false, hasSchema: true, protocolFile: PROTOCOL_FILE });
  assert.match(injected, /## 공통 실행 규율/);
  assert.match(injected, /지정된 출력 JSON 스키마/);
  assert.match(injected.trimEnd(), /\[시작하라\]$/);

  // Resume skips protocol injection but keeps schema reminder if requested
  const resumed = applyWorkerProtocol('Follow-up\n\n[시작하라]', { isResume: true, hasSchema: true, protocolFile: PROTOCOL_FILE });
  assert.doesNotMatch(resumed, /## 공통 실행 규율/);
  assert.match(resumed, /지정된 출력 JSON 스키마/);

  // Existing prompt with progress reporting rules does not get duplicated protocol
  const manual = '작업을 시작하기 전 첫 메시지로 계획을 남겨라.\n\n[시작하라]';
  const deduped = applyWorkerProtocol(manual, { isResume: false, hasSchema: false, protocolFile: PROTOCOL_FILE });
  assert.equal(deduped, manual);
});

test('companion.mjs resolves preset --schema, preserves resumeOptions, and forwards absolute path to child', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-orchestrator-schema-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const scriptsDir = path.join(root, 'scripts');
  const referencesDir = path.join(root, 'references');
  const schemasDir = path.join(root, 'schemas');
  const fakeHome = path.join(root, 'fake-home');
  const accountHome = path.join(root, 'account-home');
  const companionScript = path.join(root, 'vendor', 'codex-companion', 'scripts', 'codex-companion.mjs');

  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.mkdirSync(referencesDir, { recursive: true });
  fs.mkdirSync(schemasDir, { recursive: true });
  fs.mkdirSync(accountHome, { recursive: true });
  fs.mkdirSync(path.dirname(companionScript), { recursive: true });

  for (const name of ['companion.mjs', 'atomic-fs.mjs', 'cli-options.mjs', 'task-identity.mjs', 'task-monitor.mjs', 'public-output.mjs', 'running-tasks.mjs', 'task-failure.mjs', 'schema-validator.mjs', 'detached-runner.mjs']) {
    fs.copyFileSync(new URL(`../scripts/${name}`, import.meta.url), path.join(scriptsDir, name));
  }
  for (const preset of SCHEMA_PRESETS) {
    fs.copyFileSync(new URL(`../schemas/${preset}.schema.json`, import.meta.url), path.join(schemasDir, `${preset}.schema.json`));
  }
  fs.copyFileSync(PROTOCOL_FILE, path.join(referencesDir, 'worker-protocol.md'));
  fs.writeFileSync(path.join(referencesDir, 'accounts.json'), JSON.stringify({ accounts: { sample: accountHome } }));

  fs.writeFileSync(companionScript, `
const args = process.argv.slice(2);
const ctx = JSON.parse(process.env.CODEX_ORCHESTRATOR_CONTEXT ?? '{}');
console.log(JSON.stringify({
  threadId: 'schema-task',
  rawOutput: JSON.stringify({ args, resumeOptions: ctx.resumeOptions, protocolFile: process.env.CODEX_ORCHESTRATOR_WORKER_PROTOCOL_FILE ?? null })
}));
`);

  const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: fakeHome, CODEX_SESSION_ID: '' };
  const wrapper = path.join(scriptsDir, 'companion.mjs');

  const res = spawnSync(process.execPath, [wrapper, 'task', '--account', 'sample', '--tier', 'light', '--schema', 'investigate', 'check flow'], {
    cwd: root, env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(res.status, 0, res.stderr);
  const captured = JSON.parse(res.stdout);
  const schemaIdx = captured.args.indexOf('--schema');
  assert.ok(schemaIdx >= 0);
  assert.equal(captured.args[schemaIdx + 1], path.join(schemasDir, 'investigate.schema.json'));
  assert.ok(captured.resumeOptions.includes('--schema'));
  assert.equal(captured.resumeOptions[captured.resumeOptions.indexOf('--schema') + 1], 'investigate');
  assert.equal(captured.protocolFile, path.join(referencesDir, 'worker-protocol.md'));

  // --no-protocol suppresses CODEX_ORCHESTRATOR_WORKER_PROTOCOL_FILE
  const noProto = spawnSync(process.execPath, [wrapper, 'task', '--account', 'sample', '--tier', 'light', '--no-protocol', 'check flow'], {
    cwd: root, env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(noProto.status, 0, noProto.stderr);
  assert.equal(JSON.parse(noProto.stdout).protocolFile, null);

  // Invalid schema fails fast before spawning child
  const bad = spawnSync(process.execPath, [wrapper, 'task', '--account', 'sample', '--tier', 'light', '--schema', 'nope', 'check flow'], {
    cwd: root, env, encoding: 'utf8', windowsHide: true
  });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /Schema not found/);

  // Real wrapper help exposes --schema and --no-protocol
  const help = spawnSync(process.execPath, [WRAPPER, 'help', 'task'], { cwd: root, env, encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--schema <value>/);
  assert.match(help.stdout, /--no-protocol/);
});

// Supported JSON Schema keywords and composition must all constrain results, while unknown validation rules must fail closed.
test('schema validation supports references, composition, scalar and array constraints, and rejects unknown rules', () => {
  const schema = {
    $defs: { label: { type: 'string', minLength: 2, maxLength: 5, pattern: '^[a-z]+$' } },
    type: 'object', required: ['name', 'items'], additionalProperties: { type: 'integer' },
    properties: {
      name: { $ref: '#/$defs/label', const: 'ok' },
      items: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'integer' } },
      choice: { anyOf: [{ const: 'a' }, { const: 'b' }] },
      combined: { allOf: [{ type: 'integer', minimum: 1 }, { maximum: 5 }] },
      exclusive: { not: { const: 'blocked' } },
      single: { oneOf: [{ type: 'string' }, { type: 'integer' }] }
    }
  };
  const valid = { name: 'ok', items: [1, 2], choice: 'a', combined: 3, exclusive: 'allowed', single: 1, count: 4 };
  assert.deepEqual(validateStructuredOutput(JSON.stringify(valid), schema), { valid: true, parsed: valid, error: null });

  for (const invalid of [
    { ...valid, name: 'too-long' },
    { ...valid, name: 'NO' },
    { ...valid, items: [] },
    { ...valid, items: [1, 1] },
    { ...valid, count: 'four' },
    { ...valid, choice: 'c' },
    { ...valid, combined: 0 },
    { ...valid, exclusive: 'blocked' },
    { ...valid, single: true }
  ]) assert.equal(validateStructuredOutput(JSON.stringify(invalid), schema).valid, false);

  assert.throws(() => loadSchemaFromText({ ...schema, properties: { unknown: { type: 'mystery' } } }), /Unsupported type/);
  assert.throws(() => loadSchemaFromText({ ...schema, unknownRule: true }), /Unsupported keyword/);
});

// A single JSON code fence embedded in explanatory text remains a supported worker output shape.
test('parse a single fenced JSON block inside surrounding text', () => {
  const schema = { type: 'object', required: ['ok'], properties: { ok: { const: true } }, additionalProperties: false };
  const raw = 'Result follows\n```json\n{"ok":true}\n```\nDone.';
  assert.deepEqual(validateStructuredOutput(raw, schema), { valid: true, parsed: { ok: true }, error: null });
});

function loadSchemaFromText(schema) {
  const file = path.join(os.tmpdir(), `codex-orchestrator-schema-${process.pid}-${Math.random()}.json`);
  try {
    fs.writeFileSync(file, JSON.stringify(schema));
    return loadSchema(file);
  } finally {
    try { fs.unlinkSync(file); } catch { /* Temporary schema may already be removed. */ }
  }
}
