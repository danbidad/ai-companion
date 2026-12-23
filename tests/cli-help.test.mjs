import test from 'node:test';
import assert from 'node:assert/strict';
import { commands, optionSpecs, parseArgs } from '../src/cli/args.mjs';
import { commandDocs, helpData, optionDocs, renderHelp, searchHelp, topics } from '../src/cli/help.mjs';

const visibleCommands = Object.keys(commands).filter(name => !name.startsWith('__'));

test('help catalog covers every visible command, option, and cross-reference', () => {
  for (const name of visibleCommands) {
    assert.ok(Object.hasOwn(commandDocs, name), `missing commandDocs entry for ${name}`);
    assert.ok(commandDocs[name].details?.length > 0, `missing details for ${name}`);
    assert.ok(commandDocs[name].examples?.length > 0, `missing examples for ${name}`);
    assert.ok(commandDocs[name].keywords?.length > 0, `missing keywords for ${name}`);
    for (const ref of commandDocs[name].related ?? []) {
      assert.ok(visibleCommands.includes(ref) || Object.hasOwn(topics, ref), `broken related link '${ref}' on ${name}`);
    }
  }
  for (const option of Object.keys(optionSpecs)) {
    assert.ok(Boolean(optionDocs[option]), `missing optionDocs entry for ${option}`);
  }
});

test('renderHelp covers overview, commands, aliases, topics, all, and search', () => {
  const overview = renderHelp();
  assert.match(overview, /Common tasks:/);
  assert.match(overview, /Topics \(aic help <topic>\):/);
  assert.match(overview, /aic help all/);

  const lsHelp = renderHelp('ls');
  assert.match(lsHelp, /^Usage: aic ps /);
  assert.match(lsHelp, /Aliases: ls, status/);
  assert.match(lsHelp, /Examples:/);
  assert.match(lsHelp, /today or yesterday/);
  for (const option of ['--days', '--role', '--account', '--query']) assert.ok(lsHelp.includes(option));
  assert.throws(() => parseArgs(['ps', '--days', '0']), /requires an integer/);

  const aiTopic = renderHelp('AI');
  assert.match(aiTopic, /^ai - Guide for AI agents/);
  assert.match(aiTopic, /--wake-on-alert/);
  assert.match(aiTopic, /aic roles, aic agents/);
  assert.doesNotMatch(aiTopic, /aic roles --json/);
  assert.match(renderHelp('roles'), /aic roles --json/);

  const topicList = renderHelp('topics');
  for (const name of Object.keys(topics)) assert.match(topicList, new RegExp(`\\b${name}\\b`));

  const full = renderHelp('all');
  for (const name of visibleCommands) assert.match(full, new RegExp(`COMMAND: ${name}\\b`));
  for (const name of Object.keys(topics)) assert.match(full, new RegExp(`TOPIC: ${name}\\b`));

  const englishHits = renderHelp('account pool');
  assert.match(englishHits, /accounts-routing/);
  assert.match(englishHits, /run --pool/);

  const koreanHits = renderHelp('취소');
  assert.match(koreanHits, /\bcancel\b/);

  const roleHits = searchHelp('role');
  assert.ok(roleHits.some(hit => hit.kind === 'command' && hit.name === 'roles'));
  assert.ok(roleHits.some(hit => hit.kind === 'topic' && hit.name === 'roles-config'));
  assert.ok(roleHits.some(hit => hit.kind === 'option' && hit.name === 'run --role'));

  const typo = renderHelp('workflws');
  assert.match(typo, /Did you mean: aic help workflows/);
});

test('helpData returns consistent structured JSON for overview, commands, topics, all, and queries', () => {
  const overview = helpData('');
  assert.equal(overview.commands.length, visibleCommands.length);
  assert.equal(overview.topics.length, Object.keys(topics).length);
  assert.deepEqual(helpData('all'), overview);

  const onlyTopics = helpData('topics');
  assert.equal(onlyTopics.topics.length, Object.keys(topics).length);
  assert.equal(onlyTopics.commands, undefined);

  const cmd = helpData('  Watch ');
  assert.equal(cmd.command.name, 'watch');
  assert.ok(cmd.command.options.some(opt => opt.name === '--wake-on-alert' && opt.description));

  const topic = helpData('Exit-Codes');
  assert.equal(topic.topic.name, 'exit-codes');

  const searched = helpData('quota');
  assert.equal(searched.command.name, 'quota');
  const multi = helpData('silence timeout');
  assert.ok(multi.matches.some(hit => hit.name === 'watch --silence-timeout-ms' || hit.name === 'watch'));
});

test('parseArgs accepts multi-word help queries and --json, and gives helpful typo errors', () => {
  const parsed = parseArgs(['help', '--json', 'account', 'pool']);
  assert.equal(parsed.command, 'help');
  assert.equal(parsed.options.json, true);
  assert.deepEqual(parsed.positionals, ['account', 'pool']);

  assert.throws(() => parseArgs(['wach', 'id1']), /Did you mean 'watch'\?.*aic help wach/);
  assert.throws(() => parseArgs(['run', '--agnt', 'codex', 'hi']), /Did you mean '--agent'\?/);
  assert.throws(() => parseArgs(['run', '--running', 'hi']), /'--running' is accepted by: ps/);
  assert.throws(() => parseArgs(['run', '--runing', 'hi']), /Did you mean '--running' \(accepted by: ps\)\?/);
});

test('inline prompts are documented and use a command-specific -p alias', () => {
  for (const command of ['run', 'resume']) {
    assert.match(renderHelp(command), /-p, --prompt <text>/);
  }
  assert.match(renderHelp('ui'), /-p, --port <number>/);
  assert.equal(parseArgs(['ui', '-p', '8080']).options.port, 8080);
  assert.equal(parseArgs(['task', '--prompt=--literal']).options.prompt, '--literal');
  assert.equal(parseArgs(['resume', 'task-id', '-p', 'Review this']).options.prompt, 'Review this');
  assert.throws(() => parseArgs(['run', '-p', '   ']), /requires a non-empty value/);
  assert.throws(() => parseArgs(['run', '--prompt', '--json']), /requires a value/);
  assert.throws(() => parseArgs(['run', '-p', 'unquoted', 'text']), /Quote the text as one argument/);
  assert.throws(() => parseArgs(['run', '-p', 'text', '-f', 'prompt.txt']), /without --prompt-file/);
});
