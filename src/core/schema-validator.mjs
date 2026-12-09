import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_PRESETS, SCHEMAS_DIR } from '../contracts.mjs';
import { resolveHomeDir } from './config.mjs';

export function isPresetName(value) {
  return typeof value === 'string' && SCHEMA_PRESETS.includes(value);
}

export function resolveSchemaPath(schemaArg, cwd = process.cwd(), { homeDir = resolveHomeDir() } = {}) {
  const raw = String(schemaArg ?? '').trim();
  if (!raw) {
    throw new Error(`Missing --schema value. Use a preset (${SCHEMA_PRESETS.join(', ')}) or a JSON Schema file path.`);
  }
  const preset = SCHEMA_PRESETS.includes(raw) ? raw : null;
  const userSchemas = path.resolve(homeDir, 'schemas');
  const candidates = preset
    ? [path.join(SCHEMAS_DIR, preset + '.schema.json')]
    : [path.resolve(cwd, raw)];
  if (!preset && /^[a-z0-9_.-]+$/i.test(raw) && raw !== '.' && raw !== '..') {
    candidates.push(path.join(userSchemas, raw), path.join(userSchemas, raw + '.schema.json'),
      path.join(userSchemas, raw + '.json'));
  }
  const resolvedPath = candidates.find(file => fs.statSync(file, { throwIfNoEntry: false })?.isFile());
  if (!resolvedPath) {
    throw new Error(
      `Schema not found: ${raw} (${candidates.join(', ')}). Available presets: ${SCHEMA_PRESETS.join(', ')}.`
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
  try {
    assertSupportedSchema(parsed, parsed);
  } catch (error) {
    throw new Error(`Invalid JSON Schema file (${schemaPath}): ${error.message}`, { cause: error });
  }
  return parsed;
}

export function parseJsonCandidate(rawOutput) {
  const text = typeof rawOutput === 'string' ? rawOutput.trim() : '';
  if (!text) {
    return { parsed: null, parseError: 'The agent did not return a final structured message.' };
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
    if (blocks.length === 1) {
      try {
        return { parsed: JSON.parse(blocks[0][1]), parseError: null };
      } catch {
        // Use the original parse error when the fenced content is also invalid.
      }
    }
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
const SUPPORTED_KEYWORDS = new Set([
  '$schema', '$id', '$comment', 'title', 'description', 'default', 'examples', '$defs', 'definitions', '$ref',
  'type', 'enum', 'const', 'minLength', 'maxLength', 'pattern', 'minimum', 'maximum', 'exclusiveMinimum',
  'exclusiveMaximum', 'multipleOf', 'items', 'minItems', 'maxItems', 'uniqueItems', 'required', 'properties',
  'additionalProperties', 'anyOf', 'oneOf', 'allOf', 'not'
]);
function resolveRef(root, ref) {
  if (ref === '#') return root;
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
  const invalid = key => { throw new Error('Invalid ' + key + ' at ' + pointer); };
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.length || new Set(types).size !== types.length) invalid('type');
    for (const type of types) {
      if (!VALID_TYPES.has(type)) throw new Error('Unsupported type ' + type + ' at ' + pointer);
    }
  }
  if (schema.$ref !== undefined) {
    const target = resolveRef(rootSchema, schema.$ref);
    if (typeof target !== 'boolean' && (!target || typeof target !== 'object' || Array.isArray(target))) invalid('$ref target');
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') invalid('pattern');
    try {
      new RegExp(schema.pattern);
    } catch {
      invalid('pattern');
    }
  }
  for (const key of ['minLength', 'maxLength', 'minItems', 'maxItems']) {
    if (schema[key] !== undefined && (!Number.isInteger(schema[key]) || schema[key] < 0)) invalid(key);
  }
  for (const key of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf']) {
    if (schema[key] !== undefined && !Number.isFinite(schema[key])) invalid(key);
  }
  if (schema.multipleOf !== undefined && schema.multipleOf <= 0) invalid('multipleOf');
  if (schema.uniqueItems !== undefined && typeof schema.uniqueItems !== 'boolean') invalid('uniqueItems');
  if (schema.enum !== undefined && (!Array.isArray(schema.enum) || !schema.enum.length)) invalid('enum');
  if (schema.required !== undefined && (!Array.isArray(schema.required)
    || schema.required.some(key => typeof key !== 'string') || new Set(schema.required).size !== schema.required.length)) {
    invalid('required');
  }
  for (const key of ['properties', '$defs', 'definitions']) {
    if (schema[key] === undefined) continue;
    if (!schema[key] || typeof schema[key] !== 'object' || Array.isArray(schema[key])) invalid(key);
    for (const [name, child] of Object.entries(schema[key])) assertSupportedSchema(child, rootSchema, pointer + '/' + key + '/' + name);
  }
  for (const key of ['items', 'additionalProperties', 'not']) {
    if (schema[key] !== undefined) assertSupportedSchema(schema[key], rootSchema, pointer + '/' + key);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (schema[key] === undefined) continue;
    if (!Array.isArray(schema[key]) || !schema[key].length) invalid(key);
    schema[key].forEach((child, i) => assertSupportedSchema(child, rootSchema, pointer + '/' + key + '/' + i));
  }
}
function deepEqual(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  const other = Object.keys(b);
  return keys.length === other.length && keys.every(k => Object.hasOwn(b, k) && deepEqual(a[k], b[k]));
}
function validateNode(value, schema, pointer, errors, root, active) {
  if (schema === false) {
    errors.push(pointer + ': schema rejects value.');
    return;
  }
  if (!schema || typeof schema !== 'object') return;
  const fail = message => errors.push(`${pointer}: ${message}`);
  if (schema.$ref) {
    const key = `${pointer}::${schema.$ref}`;
    if (!active.has(key)) {
      active.add(key);
      try {
        validateNode(value, resolveRef(root, schema.$ref), pointer, errors, root, active);
      } catch (error) {
        fail(error.message);
      } finally {
        active.delete(key);
      }
    }
  }
  const valid = sub => {
    const branchErrors = [];
    validateNode(value, sub, pointer, branchErrors, root, active);
    return branchErrors.length === 0;
  };
  if (schema.anyOf && !schema.anyOf.some(valid)) fail('anyOf failed.');
  if (schema.oneOf && schema.oneOf.filter(valid).length !== 1) fail('oneOf failed.');
  if (schema.allOf && !schema.allOf.every(valid)) fail('allOf failed.');
  if (schema.not !== undefined && valid(schema.not)) fail('not failed.');
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some(type => matchesType(value, type))) {
      fail('expected type ' + types.join('|') + '.');
      return;
    }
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
    if (value < schema.minimum) fail('minimum constraint failed.');
    if (value > schema.maximum) fail('maximum constraint failed.');
    if (value <= schema.exclusiveMinimum) fail('exclusiveMinimum constraint failed.');
    if (value >= schema.exclusiveMaximum) fail('exclusiveMaximum constraint failed.');
    if (typeof schema.multipleOf === 'number') {
      const ratio = value / schema.multipleOf;
      const tolerance = Math.min(0.01, Number.EPSILON * Math.max(1, Math.abs(ratio)) * 2);
      if (!Number.isFinite(ratio) || Math.abs(ratio - Math.round(ratio)) > tolerance) fail('multipleOf constraint failed.');
    }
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

export function buildSchemaInstruction(schema) {
  return 'Return only a JSON value that conforms to the following JSON Schema.\n\n'
    + '~~~json\n' + JSON.stringify(schema, null, 2) + '\n~~~';
}

export function buildRepairPrompt(rawOutput, validationError, schema) {
  return [
    'Repair the previous response while preserving its substantive content.',
    'Validation error: ' + validationError,
    'Previous response (JSON encoded):\n' + JSON.stringify(rawOutput),
    buildSchemaInstruction(schema)
  ].join('\n\n');
}
