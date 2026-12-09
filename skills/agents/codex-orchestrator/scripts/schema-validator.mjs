import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SCHEMA_PRESETS = Object.freeze(['code-change', 'investigate', 'test-run', 'review']);
export const SCHEMAS_DIR = fileURLToPath(new URL('../schemas', import.meta.url));

export function isPresetName(value) {
  return typeof value === 'string' && SCHEMA_PRESETS.includes(value);
}

export function resolveSchemaPath(schemaArg, cwd = process.cwd(), schemasDir = SCHEMAS_DIR) {
  const raw = String(schemaArg ?? '').trim();
  if (!raw) {
    throw new Error(`Missing --schema value. Use a preset (${SCHEMA_PRESETS.join(', ')}) or a JSON Schema file path.`);
  }
  const preset = SCHEMA_PRESETS.includes(raw) ? raw : null;
  const resolvedPath = preset ? path.join(schemasDir, `${preset}.schema.json`) : path.resolve(cwd, raw);
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(
      `Schema not found: ${raw} (${resolvedPath}). Available presets: ${SCHEMA_PRESETS.join(', ')}.`
    );
  }
  return { raw, preset, path: resolvedPath };
}

export function loadSchema(schemaPath) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(schemaPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`Invalid JSON Schema file (${schemaPath}): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid JSON Schema file (${schemaPath}): root must be a JSON object.`);
  }
  assertSupportedSchema(parsed, parsed);
  return parsed;
}

export function parseJsonCandidate(rawOutput) {
  const text = typeof rawOutput === 'string' ? rawOutput.trim() : '';
  if (!text) {
    return { parsed: null, parseError: 'Codex did not return a final structured message.' };
  }
  try {
    return { parsed: JSON.parse(text), parseError: null };
  } catch (directError) {
    const fenced = /^```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```$/i.exec(text);
    if (fenced) {
      try {
        return { parsed: JSON.parse(fenced[1].trim()), parseError: null };
      } catch {
        // Fall through to report the original parse error.
      }
    }
    const blocks = [...text.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/gi)];
    if (blocks.length === 1) { try { return { parsed: JSON.parse(blocks[0][1]), parseError: null }; } catch {} }
    return { parsed: null, parseError: directError instanceof Error ? directError.message : String(directError) };
  }
}

function matchesType(value, expected) {
  switch (expected) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    default:
      return false;
  }
}

const VALID_TYPES = new Set(['null', 'boolean', 'integer', 'number', 'string', 'array', 'object']);
const SUPPORTED_KEYWORDS = new Set(['$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', '$defs', 'definitions', '$ref', 'type', 'enum', 'const', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf', 'items', 'minItems', 'maxItems', 'uniqueItems', 'required', 'properties', 'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not']);
function resolveRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) throw new Error(`Unsupported reference: ${ref}`);
  let node = root;
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) throw new Error(`Unresolved reference: ${ref}`);
    node = node[key];
  }
  return node;
}
export function assertSupportedSchema(schema, rootSchema = schema, pointer = '#') {
  if (typeof schema === 'boolean') return;
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new Error(`Invalid schema at ${pointer}`);
  for (const key of Object.keys(schema)) if (!SUPPORTED_KEYWORDS.has(key)) throw new Error(`Unsupported keyword ${key} at ${pointer}`);
  if (schema.type !== undefined) for (const type of Array.isArray(schema.type) ? schema.type : [schema.type]) if (!VALID_TYPES.has(type)) throw new Error(`Unsupported type ${type} at ${pointer}`);
  if (schema.$ref !== undefined) resolveRef(rootSchema, schema.$ref);
  if (schema.pattern !== undefined) { try { new RegExp(schema.pattern); } catch { throw new Error(`Invalid pattern at ${pointer}`); } }
  for (const key of ['properties', '$defs', 'definitions']) if (schema[key]) for (const [name, child] of Object.entries(schema[key])) assertSupportedSchema(child, rootSchema, `${pointer}/${key}/${name}`);
  for (const key of ['items', 'additionalProperties', 'not']) if (schema[key] !== undefined) assertSupportedSchema(schema[key], rootSchema, `${pointer}/${key}`);
  for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(schema[key])) schema[key].forEach((child, i) => assertSupportedSchema(child, rootSchema, `${pointer}/${key}/${i}`));
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a), other = Object.keys(b);
  return keys.length === other.length && keys.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}
function validateNode(value, schema, pointer, errors, root, active) {
  if (schema === false) { errors.push(`${pointer}: schema rejects value.`); return; }
  if (!schema || typeof schema !== 'object') return;
  const fail = message => errors.push(`${pointer}: ${message}`);
  if (schema.$ref) {
    const key = `${pointer}::${schema.$ref}`;
    if (!active.has(key)) { active.add(key); try { validateNode(value, resolveRef(root, schema.$ref), pointer, errors, root, active); } catch (e) { fail(e.message); } finally { active.delete(key); } }
  }
  const valid = sub => { const e = []; validateNode(value, sub, pointer, e, root, active); return e.length === 0; };
  if (schema.anyOf && !schema.anyOf.some(valid)) fail('anyOf failed.');
  if (schema.oneOf && schema.oneOf.filter(valid).length !== 1) fail('oneOf failed.');
  if (schema.allOf && !schema.allOf.every(valid)) fail('allOf failed.');
  if (schema.not !== undefined && valid(schema.not)) fail('not failed.');
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(type => matchesType(value, type))) { fail(`expected type ${types.join('|')}.`); return; }
  }
  if (schema.enum && !schema.enum.some(x => deepEqual(x, value))) fail('value must be one of enum.');
  if (Object.hasOwn(schema, 'const') && !deepEqual(schema.const, value)) fail('value must equal const.');
  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) fail(`string length must be >= ${schema.minLength}.`);
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) fail(`string length must be <= ${schema.maxLength}.`);
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) fail('pattern mismatch.');
  }
  if (typeof value === 'number') {
    for (const [key, bad] of [['minimum', value < schema.minimum], ['maximum', value > schema.maximum], ['exclusiveMinimum', value <= schema.exclusiveMinimum], ['exclusiveMaximum', value >= schema.exclusiveMaximum]]) if (typeof schema[key] === 'number' && bad) fail(`${key} constraint failed.`);
    if (typeof schema.multipleOf === 'number') { const n = value / schema.multipleOf; if (!Number.isFinite(n) || Math.abs(n - Math.round(n)) > 1e-9 * Math.max(1, Math.abs(n))) fail('multipleOf constraint failed.'); }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) fail('minItems constraint failed.');
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) fail('maxItems constraint failed.');
    if (schema.uniqueItems && value.some((x, i) => value.slice(0, i).some(y => deepEqual(x, y)))) fail('uniqueItems constraint failed.');
    if (schema.items !== undefined) value.forEach((v, i) => validateNode(v, schema.items, `${pointer}[${i}]`, errors, root, active));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) errors.push(`${pointer}.${key}: missing required property.`);
    for (const [key, v] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) validateNode(v, properties[key], `${pointer}.${key}`, errors, root, active);
      else if (schema.additionalProperties === false) errors.push(`${pointer}.${key}: unexpected additional property.`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validateNode(v, schema.additionalProperties, `${pointer}.${key}`, errors, root, active);
    }
  }
}
export function validateSchema(data, schema) {
  const errors = [];
  validateNode(data, schema, '$', errors, schema, new Set());
  return { valid: errors.length === 0, errors };
}

export function validateStructuredOutput(rawOutput, schema) {
  const { parsed, parseError } = parseJsonCandidate(rawOutput);
  if (parseError) {
    return { valid: false, parsed: null, error: `Invalid JSON output: ${parseError}` };
  }
  const validation = validateSchema(parsed, schema);
  if (!validation.valid) {
    return {
      valid: false,
      parsed: null,
      error: `Output does not match schema: ${validation.errors.slice(0, 5).join('; ')}`
    };
  }
  return { valid: true, parsed, error: null };
}
