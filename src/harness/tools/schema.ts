// JSON Schema 子集校验器：type(含联合)/enum/required/properties/additionalProperties/items/数值范围/字符串约束/anyOf/oneOf。
// 用于工具入参预校验与输出契约检查（设计 §6.1；2026-12-25 Phase 2）。

import type { JsonSchema } from "../types";

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesType(value: unknown, actual: string, expected: string): boolean {
  if (expected === "any") return true;
  if (expected === "integer") return actual === "number" && Number.isFinite(value) && Number.isInteger(value);
  if (expected === "number") return actual === "number" && Number.isFinite(value);
  return actual === expected;
}

export function validateAgainstJsonSchema(value: unknown, schema: JsonSchema, path = "$"): string | null {
  if (Array.isArray(schema.anyOf)) {
    const ok = (schema.anyOf as JsonSchema[]).some((sub) => validateAgainstJsonSchema(value, sub, path) === null);
    if (!ok) return `${path}: value does not match any allowed schema`;
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = (schema.oneOf as JsonSchema[]).filter((sub) => validateAgainstJsonSchema(value, sub, path) === null).length;
    if (matches !== 1) return `${path}: value must match exactly one allowed schema (matched ${matches})`;
  }

  const actual = jsonTypeOf(value);
  if (typeof schema.type === "string") {
    if (!matchesType(value, actual, schema.type)) return `${path}: expected ${schema.type}, got ${actual}`;
  } else if (Array.isArray(schema.type)) {
    const allowed = (schema.type as unknown[]).filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesType(value, actual, t))) {
      return `${path}: expected one of [${allowed.join(" | ")}], got ${actual}`;
    }
  }

  if (Array.isArray(schema.enum)) {
    const allowed = schema.enum as unknown[];
    if (!allowed.some((candidate) => candidate === value)) {
      return `${path}: value must be one of [${allowed.map((v) => JSON.stringify(v)).join(", ")}]`;
    }
  }

  if (actual === "number" && typeof value === "number") {
    if (!Number.isFinite(value)) return `${path}: expected finite number, got ${value}`;
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${path}: must be >= ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${path}: must be <= ${schema.maximum}`;
  }

  if (actual === "string" && typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return `${path}: length must be >= ${schema.minLength}`;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return `${path}: length must be <= ${schema.maxLength}`;
    if (typeof schema.pattern === "string") {
      let re: RegExp;
      try {
        re = new RegExp(schema.pattern);
      } catch {
        return `${path}: invalid schema pattern /${schema.pattern}/`;
      }
      if (!re.test(value)) return `${path}: must match pattern /${schema.pattern}/`;
    }
  }

  if (actual === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
    for (const key of required) {
      if (!Object.hasOwn(record, key)) return `${path}: missing required property "${key}"`;
    }
    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(record)) {
        if (!Object.hasOwn(properties, key)) return `${path}: unexpected property "${key}"`;
      }
    }
    for (const [key, subSchema] of Object.entries(properties)) {
      if (Object.hasOwn(record, key)) {
        const error = validateAgainstJsonSchema(record[key], subSchema, `${path}.${key}`);
        if (error) return error;
      }
    }
  }

  if (actual === "array" && schema.items && typeof schema.items === "object") {
    const itemsSchema = schema.items as JsonSchema;
    const items = value as unknown[];
    for (let i = 0; i < items.length; i++) {
      const error = validateAgainstJsonSchema(items[i], itemsSchema, `${path}[${i}]`);
      if (error) return error;
    }
  }
  return null;
}
