import { parseProgressMarker, REPORT_STATUSES } from '../contracts.mjs';

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const VALID_STATUS_SET = new Set(REPORT_STATUSES);

function stripOuterFence(text) {
  const trimmed = String(text ?? '').trim();
  const match = trimmed.match(/^```(?:markdown|md)?\r?\n([\s\S]*?)\r?\n```$/i);
  return match ? match[1].trimStart() : trimmed;
}

function stripLeadingProgressLines(text) {
  const lines = text.split(/\r?\n/);
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    if (!trimmed) {
      index += 1;
      continue;
    }
    if (parseProgressMarker(trimmed)) {
      index += 1;
      continue;
    }
    break;
  }
  if (index > 0 && index < lines.length && lines[index].trim() === '---') {
    return lines.slice(index).join('\n');
  }
  return text;
}

function unquote(value) {
  const trimmed = value.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseReportFrontmatter(rawOutput) {
  const text = stripLeadingProgressLines(stripOuterFence(rawOutput));
  const match = text.match(FRONTMATTER_RE);
  if (!match) {
    return {
      valid: false,
      error: `Missing YAML frontmatter with status (${REPORT_STATUSES.join(', ')}).`,
      status: null,
      summary: null,
      body: text
    };
  }
  let status = null;
  let summary = null;
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = unquote(line.slice(colon + 1));
    if (key === 'status' && value) status = value.toLowerCase();
    else if (key === 'summary' && value) summary = value;
  }
  if (!status || !VALID_STATUS_SET.has(status)) {
    return {
      valid: false,
      error: `Invalid or missing frontmatter status '${status ?? ''}'. Use one of: ${REPORT_STATUSES.join(', ')}.`,
      status: null,
      summary,
      body: text.slice(match[0].length).trimStart()
    };
  }
  return {
    valid: true,
    error: null,
    status,
    summary,
    body: text.slice(match[0].length).trimStart()
  };
}

export function buildReportRepairPrompt(error) {
  return [
    `Repair the previous response: ${error}`,
    'Return the complete final report starting with YAML frontmatter only:',
    '---',
    `status: <${REPORT_STATUSES.join('|')}>`,
    'summary: <one-line summary>',
    '---',
    'Follow immediately with the markdown report body.'
  ].join('\n');
}
