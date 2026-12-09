export const COMPANION_OPTIONS = {
  task: { values: ['model', 'effort', 'cwd', 'prompt-file', 'resume', 'schema'], booleans: ['json', 'write', 'danger', 'resume-last'] },
  status: { values: ['cwd', 'timeout-ms', 'poll-interval-ms'], booleans: ['json', 'all', 'wait', 'workspace'] },
  result: { values: ['cwd'], booleans: ['json'] }, cancel: { values: ['cwd'], booleans: ['json'] },
  watch: { values: [], booleans: ['json'] }, gc: { values: [], booleans: ['json'] },
  help: { values: [], booleans: [] }, 'list-accounts': { values: [], booleans: [] }
};
export function companionOption(command, token) {
  if (!token.startsWith('--')) return null;
  const schema = COMPANION_OPTIONS[command]; if (!schema) return null;
  const equals = token.indexOf('='); const name = token.slice(2, equals < 0 ? undefined : equals);
  if (!schema.values.includes(name) && !schema.booleans.includes(name)) return null;
  return { name, takesValue: schema.values.includes(name), inline: equals >= 0, value: equals >= 0 ? token.slice(equals + 1) : undefined };
}
export function parseCompanionOptions(command, args) {
  const tokens = [], values = {}, booleans = {};
  for (let i = 1; i < args.length; i++) {
    const option = companionOption(command, args[i]); if (!option) continue;
    tokens.push({ ...option, index: i });
    if (option.takesValue) { values[option.name] = option.inline ? option.value : args[++i]; }
    else booleans[option.name] = option.value !== 'false';
  }
  return { tokens, values, booleans };
}
