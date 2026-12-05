import { utf8ByteLength } from './strict-json-parser';
import {
  FiniteSchemaNode, FiniteSchemaValidation, JsonLiteral,
  MAX_ARRAY_LENGTH, MAX_ENUM_VALUES, MAX_LITERAL_STRING_BYTES, MAX_OBJECT_FIELDS,
  MAX_SCHEMA_BYTES, MAX_SCHEMA_DEPTH, MAX_SCHEMA_NODES, MAX_TUPLE_ITEMS, MAX_UNION_VARIANTS,
} from './finite-schema-types';

/** Bounded ASCII identifier accepted for object field names and union tags. */
const IDENTIFIER_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
function isValidLiteral(value: unknown): value is JsonLiteral {
  if (value === null) return true;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isInteger(value) && Number.isSafeInteger(value);
  if (typeof value === 'string') {
    return !hasControlCharacters(value) && utf8ByteLength(value) <= MAX_LITERAL_STRING_BYTES;
  }
  return false;
}

function literalTypeTag(value: JsonLiteral): string {
  return value === null ? 'null' : typeof value;
}

interface SchemaParseContext {
  errors: string[];
  nodeCount: number;
}

function failSchema(ctx: SchemaParseContext, message: string): undefined {
  if (ctx.errors.length === 0) ctx.errors.push(message);
  return undefined;
}

/**
 * Builds one validated {@link FiniteSchemaNode}, enforcing every finite
 * bound as it recurses. Stops at the first violation (`ctx.errors` becomes
 * non-empty) rather than continuing to build a tree that will be discarded.
 */
function buildSchemaNode(raw: unknown, ctx: SchemaParseContext, depth: number): FiniteSchemaNode | undefined {
  if (ctx.errors.length > 0) return undefined;
  if (depth > MAX_SCHEMA_DEPTH) {
    return failSchema(ctx, `schema exceeds maximum depth of ${MAX_SCHEMA_DEPTH}`);
  }
  ctx.nodeCount += 1;
  if (ctx.nodeCount > MAX_SCHEMA_NODES) {
    return failSchema(ctx, `schema exceeds maximum node count of ${MAX_SCHEMA_NODES}`);
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return failSchema(ctx, 'schema node must be a JSON object');
  }

  const node = raw as Record<string, unknown>;
  switch (node.type) {
    case 'const': return parseConst(node, ctx);
    case 'boolean': return parseBoolean(node, ctx);
    case 'string': return parseString(node, ctx);
    case 'enum': return parseEnum(node, ctx);
    case 'integer': return parseInteger(node, ctx);
    case 'object': return parseObject(node, ctx, depth);
    case 'tuple': return parseTuple(node, ctx, depth);
    case 'array': return parseArray(node, ctx, depth);
    case 'union': return parseUnion(node, ctx, depth);
    default:
      return failSchema(
        ctx,
        'schema node "type" must be one of: const, boolean, string, enum, integer, object, tuple, array, union',
      );
  }
}

function parseConst(node: Record<string, unknown>, ctx: SchemaParseContext): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 2 || !('value' in node)) {
    return failSchema(ctx, 'const schema must have exactly "type" and "value"');
  }
  if (!isValidLiteral(node.value)) {
    return failSchema(ctx, 'const value must be a bounded string, a safe integer, a boolean, or null');
  }
  return { type: 'const', value: node.value as JsonLiteral };
}

function parseBoolean(node: Record<string, unknown>, ctx: SchemaParseContext): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 1) {
    return failSchema(ctx, 'boolean schema must have only "type"');
  }
  return { type: 'boolean' };
}

function parseString(node: Record<string, unknown>, ctx: SchemaParseContext): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 1) {
    return failSchema(ctx, 'string schema must have only "type"');
  }
  return { type: 'string' };
}

function parseEnum(node: Record<string, unknown>, ctx: SchemaParseContext): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 2 || !('values' in node)) {
    return failSchema(ctx, 'enum schema must have exactly "type" and "values"');
  }
  const values = node.values;
  if (!Array.isArray(values) || values.length === 0) {
    return failSchema(ctx, 'enum values must be a non-empty array');
  }
  if (values.length > MAX_ENUM_VALUES) {
    return failSchema(ctx, `enum values must contain at most ${MAX_ENUM_VALUES} entries`);
  }
  for (const value of values) {
    if (!isValidLiteral(value)) {
      return failSchema(ctx, 'enum values must be bounded strings, safe integers, booleans, or null');
    }
  }
  const literals = values as JsonLiteral[];
  const firstTag = literalTypeTag(literals[0]);
  if (!literals.every((value) => literalTypeTag(value) === firstTag)) {
    return failSchema(ctx, 'enum values must all be the same JSON type');
  }
  const uniqueCount = new Set(literals.map((value) => JSON.stringify(value))).size;
  if (uniqueCount !== literals.length) {
    return failSchema(ctx, 'enum values must be unique');
  }
  return { type: 'enum', values: literals };
}

function parseInteger(node: Record<string, unknown>, ctx: SchemaParseContext): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 3 || !('minimum' in node) || !('maximum' in node)) {
    return failSchema(ctx, 'integer schema must have exactly "type", "minimum", and "maximum"');
  }
  const { minimum, maximum } = node;
  if (typeof minimum !== 'number' || !Number.isSafeInteger(minimum)) {
    return failSchema(ctx, 'integer minimum must be a safe integer');
  }
  if (typeof maximum !== 'number' || !Number.isSafeInteger(maximum)) {
    return failSchema(ctx, 'integer maximum must be a safe integer');
  }
  if (maximum < minimum) {
    return failSchema(ctx, 'integer maximum must be >= minimum');
  }
  return { type: 'integer', minimum, maximum };
}

function parseObject(node: Record<string, unknown>, ctx: SchemaParseContext, depth: number): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 2 || !('fields' in node)) {
    return failSchema(ctx, 'object schema must have exactly "type" and "fields"');
  }
  const fieldsRaw = node.fields;
  if (typeof fieldsRaw !== 'object' || fieldsRaw === null || Array.isArray(fieldsRaw)) {
    return failSchema(ctx, 'object "fields" must be a JSON object mapping field name to schema');
  }
  const fieldNames = Object.keys(fieldsRaw);
  if (fieldNames.length === 0) {
    return failSchema(ctx, 'object schema must declare at least one field');
  }
  if (fieldNames.length > MAX_OBJECT_FIELDS) {
    return failSchema(ctx, `object schema must declare at most ${MAX_OBJECT_FIELDS} fields`);
  }
  for (const name of fieldNames) {
    if (!IDENTIFIER_PATTERN.test(name)) {
      return failSchema(ctx, `object field name "${name}" is not a bounded ASCII identifier`);
    }
  }
  const fields: { name: string; schema: FiniteSchemaNode }[] = [];
  for (const name of fieldNames) {
    const child = buildSchemaNode((fieldsRaw as Record<string, unknown>)[name], ctx, depth + 1);
    if (!child) return undefined;
    fields.push({ name, schema: child });
  }
  return { type: 'object', fields };
}

function parseTuple(node: Record<string, unknown>, ctx: SchemaParseContext, depth: number): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 2 || !('items' in node)) {
    return failSchema(ctx, 'tuple schema must have exactly "type" and "items"');
  }
  const itemsRaw = node.items;
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0) {
    return failSchema(ctx, 'tuple "items" must be a non-empty array');
  }
  if (itemsRaw.length > MAX_TUPLE_ITEMS) {
    return failSchema(ctx, `tuple schema must declare at most ${MAX_TUPLE_ITEMS} items`);
  }
  const items: FiniteSchemaNode[] = [];
  for (const itemRaw of itemsRaw) {
    const child = buildSchemaNode(itemRaw, ctx, depth + 1);
    if (!child) return undefined;
    items.push(child);
  }
  return { type: 'tuple', items };
}

function parseArray(node: Record<string, unknown>, ctx: SchemaParseContext, depth: number): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 3 || !('items' in node) || !('length' in node)) {
    return failSchema(ctx, 'array schema must have exactly "type", "items", and "length"');
  }
  const { length } = node;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > MAX_ARRAY_LENGTH) {
    return failSchema(ctx, `array "length" must be an integer between 0 and ${MAX_ARRAY_LENGTH}`);
  }
  const child = buildSchemaNode(node.items, ctx, depth + 1);
  if (!child) return undefined;
  return { type: 'array', items: child, length };
}

function parseUnion(node: Record<string, unknown>, ctx: SchemaParseContext, depth: number): FiniteSchemaNode | undefined {
  if (Object.keys(node).length !== 2 || !('variants' in node)) {
    return failSchema(ctx, 'union schema must have exactly "type" and "variants"');
  }
  const variantsRaw = node.variants;
  if (typeof variantsRaw !== 'object' || variantsRaw === null || Array.isArray(variantsRaw)) {
    return failSchema(ctx, 'union "variants" must be a JSON object mapping tag to schema');
  }
  const tags = Object.keys(variantsRaw);
  if (tags.length === 0) {
    return failSchema(ctx, 'union schema must declare at least one variant');
  }
  if (tags.length > MAX_UNION_VARIANTS) {
    return failSchema(ctx, `union schema must declare at most ${MAX_UNION_VARIANTS} variants`);
  }
  for (const tag of tags) {
    if (!IDENTIFIER_PATTERN.test(tag)) {
      return failSchema(ctx, `union tag "${tag}" is not a bounded ASCII identifier`);
    }
  }
  const variants: { tag: string; schema: FiniteSchemaNode }[] = [];
  for (const tag of tags) {
    const child = buildSchemaNode((variantsRaw as Record<string, unknown>)[tag], ctx, depth + 1);
    if (!child) return undefined;
    variants.push({ tag, schema: child });
  }
  return { type: 'union', variants };
}

/**
 * Validates and parses an agent-authored schema.
 *
 * Rejects anything outside the structured algebra above: floats, regex
 * domains, recursion/`$ref` (there is no such construct to begin with),
 * optional properties, `additionalProperties`, and overlapping untagged
 * unions are all structurally impossible to express, so they are rejected by
 * construction rather than by a separate deny-list. Free-form string nodes
 * are parsed here and authorized against trusted repository metadata by the
 * enclave broker before execution.
 */
export function validateSchema(raw: unknown): FiniteSchemaValidation {
  let serialized: string;
  try {
    serialized = JSON.stringify(raw) ?? '';
  } catch {
    return { valid: false, errors: ['schema must be JSON-serializable'] };
  }

  const ctx: SchemaParseContext = { errors: [], nodeCount: 0 };
  const schema = buildSchemaNode(raw, ctx, 0);
  if (!schema || ctx.errors.length > 0) {
    return { valid: false, errors: ctx.errors.length > 0 ? ctx.errors : ['invalid schema'] };
  }
  if (raw === undefined || utf8ByteLength(serialized) > MAX_SCHEMA_BYTES) {
    return { valid: false, errors: [`schema must be a JSON value of at most ${MAX_SCHEMA_BYTES} bytes`] };
  }
  return { valid: true, schema };
}
