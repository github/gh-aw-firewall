'use strict';

/** Mirrors src/bounded-execution/finite-schema.ts. Keep both implementations in parity. */

const { utf8ByteLength } = require('./strict-json');
const {
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_NODES,
  MAX_ENUM_VALUES,
  MAX_LITERAL_STRING_BYTES,
  MAX_OBJECT_FIELDS,
  MAX_TUPLE_ITEMS,
  MAX_ARRAY_LENGTH,
  MAX_UNION_VARIANTS,
  buildSchemaNode,
} = require('./schema-build');
const { validateValueAgainstSchema, canonicalizeSchemaValue } = require('./schema-value');

function validateSchema(raw) {
  let serialized;
  try {
    serialized = JSON.stringify(raw) ?? '';
  } catch {
    return { valid: false, errors: ['schema must be JSON-serializable'] };
  }

  const ctx = { errors: [], nodeCount: 0 };
  const schema = buildSchemaNode(raw, ctx, 0);
  if (!schema || ctx.errors.length > 0) {
    return { valid: false, errors: ctx.errors.length > 0 ? ctx.errors : ['invalid schema'] };
  }
  if (raw === undefined || utf8ByteLength(serialized) > MAX_SCHEMA_BYTES) {
    return { valid: false, errors: [`schema must be a JSON value of at most ${MAX_SCHEMA_BYTES} bytes`] };
  }
  return { valid: true, schema };
}

function schemaContainsFreeformString(schema) {
  switch (schema.type) {
    case 'string':
      return true;
    case 'object':
      return schema.fields.some((field) => schemaContainsFreeformString(field.schema));
    case 'tuple':
      return schema.items.some(schemaContainsFreeformString);
    case 'array':
      return schemaContainsFreeformString(schema.items);
    case 'union':
      return schema.variants.some((variant) => schemaContainsFreeformString(variant.schema));
    default:
      return false;
  }
}

/** Mirrors finite-schema.ts: only validated parsed schemas may be serialized. */
function serializeFiniteSchema(schema) {
  switch (schema.type) {
    case 'object':
      return { type: 'object', fields: Object.fromEntries(
        schema.fields.map(({ name, schema: child }) => [name, serializeFiniteSchema(child)]),
      ) };
    case 'union':
      return { type: 'union', variants: Object.fromEntries(
        schema.variants.map(({ tag, schema: child }) => [tag, serializeFiniteSchema(child)]),
      ) };
    case 'tuple':
      return { type: 'tuple', items: schema.items.map(serializeFiniteSchema) };
    case 'array':
      return { type: 'array', items: serializeFiniteSchema(schema.items), length: schema.length };
    default:
      return schema;
  }
}

module.exports = {
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_NODES,
  MAX_ENUM_VALUES,
  MAX_LITERAL_STRING_BYTES,
  MAX_OBJECT_FIELDS,
  MAX_TUPLE_ITEMS,
  MAX_ARRAY_LENGTH,
  MAX_UNION_VARIANTS,
  validateSchema,
  serializeFiniteSchema,
  validateValueAgainstSchema,
  canonicalizeSchemaValue,
  schemaContainsFreeformString,
};
