/** Maximum size, in UTF-8 bytes, of a serialized agent-authored schema. */
export const MAX_SCHEMA_BYTES = 4096;

/** Maximum nesting depth of a schema (object/tuple/array/union children). */
export const MAX_SCHEMA_DEPTH = 6;

/** Maximum total number of schema nodes (bounds parse/cardinality work). */
export const MAX_SCHEMA_NODES = 64;

/** Maximum number of members in one `enum` schema. */
export const MAX_ENUM_VALUES = 4096;

/** Maximum size, in UTF-8 bytes, of one `const`/`enum` string literal. */
export const MAX_LITERAL_STRING_BYTES = 64;

/** Maximum number of fields in one `object` schema. */
export const MAX_OBJECT_FIELDS = 16;

/** Maximum number of items in one `tuple` schema. */
export const MAX_TUPLE_ITEMS = 16;

/** Maximum fixed length of one `array` schema. */
export const MAX_ARRAY_LENGTH = 64;

/** Maximum number of variants in one `union` schema. */
export const MAX_UNION_VARIANTS = 16;

/** A JSON scalar literal usable in `const`/`enum` schema nodes. */
export type JsonLiteral = string | number | boolean | null;

export interface ConstSchemaNode {
  readonly type: 'const';
  readonly value: JsonLiteral;
}
export interface BooleanSchemaNode {
  readonly type: 'boolean';
}
export interface StringSchemaNode {
  readonly type: 'string';
}
export interface EnumSchemaNode {
  readonly type: 'enum';
  readonly values: readonly JsonLiteral[];
}
export interface IntegerSchemaNode {
  readonly type: 'integer';
  readonly minimum: number;
  readonly maximum: number;
}
export interface ObjectSchemaNode {
  readonly type: 'object';
  readonly fields: readonly { name: string; schema: FiniteSchemaNode }[];
}
export interface TupleSchemaNode {
  readonly type: 'tuple';
  readonly items: readonly FiniteSchemaNode[];
}
export interface ArraySchemaNode {
  readonly type: 'array';
  readonly items: FiniteSchemaNode;
  readonly length: number;
}
export interface UnionSchemaNode {
  readonly type: 'union';
  readonly variants: readonly { tag: string; schema: FiniteSchemaNode }[];
}

/**
 * A validated, finite response schema.
 *
 * This is the *parsed* representation — every instance has already passed
 * validateSchema's bounds (depth, node count, enum/field/item counts,
 * literal sizes). Cardinality, value validation, and canonical serialization
 * all assume that.
 */
export type FiniteSchemaNode =
  | ConstSchemaNode
  | BooleanSchemaNode
  | StringSchemaNode
  | EnumSchemaNode
  | IntegerSchemaNode
  | ObjectSchemaNode
  | TupleSchemaNode
  | ArraySchemaNode
  | UnionSchemaNode;

/** Agent-authored/wire grammar, distinct from the parsed object/union arrays. */
export type FiniteSchemaWireNode =
  | ConstSchemaNode | BooleanSchemaNode | StringSchemaNode | EnumSchemaNode | IntegerSchemaNode
  | { readonly type: 'object'; readonly fields: Readonly<Record<string, FiniteSchemaWireNode>> }
  | { readonly type: 'tuple'; readonly items: readonly FiniteSchemaWireNode[] }
  | { readonly type: 'array'; readonly items: FiniteSchemaWireNode; readonly length: number }
  | { readonly type: 'union'; readonly variants: Readonly<Record<string, FiniteSchemaWireNode>> };

/** Serializes an already validated schema; receivers must still validate independently. */
export function serializeFiniteSchema(schema: FiniteSchemaNode): FiniteSchemaWireNode {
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

export type FiniteSchemaValidation =
  | { valid: true; schema: FiniteSchemaNode }
  | { valid: false; errors: string[] };
