'use strict';

/** Mirrors src/bounded-execution/finite-schema-value.ts. */

function jsonLiteralEquals(value, literal) {
  if (literal === null) return value === null;
  if (typeof literal === 'number') return typeof value === 'number' && Number.isInteger(value) && value === literal;
  return value === literal;
}

function validateValueAgainstSchema(schema, value) {
  switch (schema.type) {
    case 'const':
      return jsonLiteralEquals(value, schema.value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'enum':
      return schema.values.some((candidate) => jsonLiteralEquals(value, candidate));
    case 'integer':
      return (
        typeof value === 'number'
        && Number.isInteger(value)
        && value >= schema.minimum
        && value <= schema.maximum
      );
    case 'object': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      if (Object.keys(value).length !== schema.fields.length) return false;
      return schema.fields.every(
        (field) =>
          Object.prototype.hasOwnProperty.call(value, field.name)
          && validateValueAgainstSchema(field.schema, value[field.name]),
      );
    }
    case 'tuple':
      return (
        Array.isArray(value)
        && value.length === schema.items.length
        && schema.items.every((itemSchema, index) => validateValueAgainstSchema(itemSchema, value[index]))
      );
    case 'array':
      return (
        Array.isArray(value)
        && value.length === schema.length
        && value.every((item) => validateValueAgainstSchema(schema.items, item))
      );
    case 'union': {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
      if (Object.keys(value).length !== 2 || !('tag' in value) || !('value' in value) || typeof value.tag !== 'string') {
        return false;
      }
      const variant = schema.variants.find((candidate) => candidate.tag === value.tag);
      return variant !== undefined && validateValueAgainstSchema(variant.schema, value.value);
    }
    default:
      return false;
  }
}

function canonicalizeSchemaValue(schema, value) {
  switch (schema.type) {
    case 'const':
      return JSON.stringify(schema.value);
    case 'boolean':
    case 'string':
    case 'enum':
    case 'integer':
      return JSON.stringify(value);
    case 'object': {
      const parts = schema.fields.map(
        (field) => `${JSON.stringify(field.name)}:${canonicalizeSchemaValue(field.schema, value[field.name])}`,
      );
      return `{${parts.join(',')}}`;
    }
    case 'tuple':
      return `[${schema.items.map((itemSchema, index) => canonicalizeSchemaValue(itemSchema, value[index])).join(',')}]`;
    case 'array':
      return `[${value.map((item) => canonicalizeSchemaValue(schema.items, item)).join(',')}]`;
    case 'union': {
      const variant = schema.variants.find((candidate) => candidate.tag === value.tag);
      if (!variant) return 'null';
      return `{"tag":${JSON.stringify(value.tag)},"value":${canonicalizeSchemaValue(variant.schema, value.value)}}`;
    }
    default:
      throw new Error(`unreachable schema type: ${schema.type}`);
  }
}

module.exports = { validateValueAgainstSchema, canonicalizeSchemaValue };
