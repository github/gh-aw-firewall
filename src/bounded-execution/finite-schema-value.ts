import { FiniteSchemaNode, JsonLiteral } from './finite-schema-types';

function jsonLiteralEquals(value: unknown, literal: JsonLiteral): boolean {
  if (literal === null) return value === null;
  if (typeof literal === 'number') return typeof value === 'number' && Number.isInteger(value) && value === literal;
  return value === literal;
}

/**
 * Strictly validates a parsed JSON value against an already-approved schema:
 * exact JSON type, enum membership, integer range, exact required
 * object/tuple/array shape (no extras, no missing fields, exact length), and
 * an explicit tagged-union variant. Never coerces.
 */
export function validateValueAgainstSchema(schema: FiniteSchemaNode, value: unknown): boolean {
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
      const obj = value as Record<string, unknown>;
      if (Object.keys(obj).length !== schema.fields.length) return false;
      return schema.fields.every(
        (field) =>
          Object.prototype.hasOwnProperty.call(obj, field.name)
          && validateValueAgainstSchema(field.schema, obj[field.name]),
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
      const obj = value as Record<string, unknown>;
      if (Object.keys(obj).length !== 2 || !('tag' in obj) || !('value' in obj) || typeof obj.tag !== 'string') {
        return false;
      }
      const variant = schema.variants.find((candidate) => candidate.tag === obj.tag);
      return variant !== undefined && validateValueAgainstSchema(variant.schema, obj.value);
    }
  }
}

/**
 * Canonically re-serializes an already-validated value.
 *
 * The broker calls this on its own parsed representation — never on the raw
 * bytes a query wrote — so two different serializations of the same
 * semantic value (whitespace, key order, numeric formatting) collapse to the
 * identical observable transcript.
 */
export function canonicalizeSchemaValue(schema: FiniteSchemaNode, value: unknown): string {
  switch (schema.type) {
    case 'const':
      return JSON.stringify(schema.value);
    case 'boolean':
    case 'string':
    case 'enum':
    case 'integer':
      return JSON.stringify(value);
    case 'object': {
      const obj = value as Record<string, unknown>;
      const parts = schema.fields.map(
        (field) => `${JSON.stringify(field.name)}:${canonicalizeSchemaValue(field.schema, obj[field.name])}`,
      );
      return `{${parts.join(',')}}`;
    }
    case 'tuple': {
      const arr = value as unknown[];
      return `[${schema.items.map((itemSchema, index) => canonicalizeSchemaValue(itemSchema, arr[index])).join(',')}]`;
    }
    case 'array': {
      const arr = value as unknown[];
      return `[${arr.map((item) => canonicalizeSchemaValue(schema.items, item)).join(',')}]`;
    }
    case 'union': {
      const obj = value as { tag: string; value: unknown };
      const variant = schema.variants.find((candidate) => candidate.tag === obj.tag);
      // Unreachable when `value` already passed validateValueAgainstSchema.
      if (!variant) return 'null';
      return `{"tag":${JSON.stringify(obj.tag)},"value":${canonicalizeSchemaValue(variant.schema, obj.value)}}`;
    }
  }
}

/** Whether a schema contains a free-form string node reserved for trusted repositories. */
export function schemaContainsFreeformString(schema: FiniteSchemaNode): boolean {
  switch (schema.type) {
    case 'string':
      return true;
    case 'object':
      return schema.fields.some(field => schemaContainsFreeformString(field.schema));
    case 'tuple':
      return schema.items.some(schemaContainsFreeformString);
    case 'array':
      return schemaContainsFreeformString(schema.items);
    case 'union':
      return schema.variants.some(variant => schemaContainsFreeformString(variant.schema));
    default:
      return false;
  }
}
