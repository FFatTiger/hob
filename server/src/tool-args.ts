import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

type JsonSchema = Record<string, unknown>;

const wrappedPrepareFns = new WeakSet<Function>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveRef(schema: JsonSchema, root: JsonSchema, seen: Set<unknown>): JsonSchema {
  if (typeof schema.$ref !== "string" || !schema.$ref.startsWith("#/")) return schema;
  if (seen.has(schema)) return schema;
  seen.add(schema);
  let target: unknown = root;
  for (const part of schema.$ref.slice(2).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isPlainObject(target) || !Object.hasOwn(target, key)) return schema;
    target = target[key];
  }
  return isPlainObject(target) ? resolveRef(target, root, seen) : schema;
}

/** 该字段的 schema 是否显式允许 null（例如传 null 表示清空/恢复默认，这类 null 不能当作没填）。 */
function schemaAllowsNull(rawSchema: unknown, root: JsonSchema, seen = new Set<unknown>()): boolean {
  if (!isPlainObject(rawSchema)) return false;
  const schema = resolveRef(rawSchema, root, seen);
  if (schema.type === "null") return true;
  if (Array.isArray(schema.type) && schema.type.includes("null")) return true;
  if (schema.nullable === true || schema.const === null) return true;
  if (Array.isArray(schema.enum) && schema.enum.includes(null)) return true;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (Array.isArray(branches) && branches.some((branch) => schemaAllowsNull(branch, root, new Set(seen)))) {
      return true;
    }
  }
  return false;
}

/** 值与 schema 声明的 default 是否相同：基础值直接比较，对象/数组按 JSON 结构比较。 */
function sameAsDefault(value: unknown, defaultValue: unknown): boolean {
  if (value === defaultValue) return true;
  if (value === null || defaultValue === null || typeof value !== "object" || typeof defaultValue !== "object") return false;
  return JSON.stringify(value) === JSON.stringify(defaultValue);
}

interface ObjectSchemaShape {
  properties: Record<string, unknown>;
  required: Set<string>;
}

function extractDirectObjectShape(schema: JsonSchema, root: JsonSchema, seen: Set<unknown>): ObjectSchemaShape | undefined {
  const resolved = resolveRef(schema, root, seen);
  let hasAny = false;
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();

  if (isPlainObject(resolved.properties)) {
    hasAny = true;
    Object.assign(properties, resolved.properties);
  }
  if (Array.isArray(resolved.required)) {
    for (const item of resolved.required) {
      if (typeof item === "string") required.add(item);
    }
  }
  if (Array.isArray(resolved.allOf)) {
    for (const part of resolved.allOf) {
      if (!isPlainObject(part)) continue;
      const shape = extractDirectObjectShape(part, root, new Set(seen));
      if (!shape) continue;
      hasAny = true;
      Object.assign(properties, shape.properties);
      for (const req of shape.required) required.add(req);
    }
  }
  return hasAny ? { properties, required } : undefined;
}

function branchMatchesDiscriminator(obj: Record<string, unknown>, shape: ObjectSchemaShape, root: JsonSchema): boolean {
  for (const [key, propSchema] of Object.entries(shape.properties)) {
    if (!Object.hasOwn(obj, key) || !isPlainObject(propSchema)) continue;
    const resolved = resolveRef(propSchema, root, new Set());
    if ("const" in resolved && resolved.const !== obj[key]) return false;
    if (Array.isArray(resolved.enum) && !resolved.enum.includes(obj[key])) return false;
  }
  return true;
}

function resolveObjectShape(rawSchema: unknown, obj: Record<string, unknown>, root: JsonSchema): ObjectSchemaShape | undefined {
  if (!isPlainObject(rawSchema)) return undefined;
  const schema = resolveRef(rawSchema, root, new Set());
  const direct = extractDirectObjectShape(schema, root, new Set());
  if (direct) return direct;

  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    const shapes = branches
      .filter(isPlainObject)
      .map((branch) => extractDirectObjectShape(branch, root, new Set()))
      .filter((shape): shape is ObjectSchemaShape => shape !== undefined);
    if (!shapes.length) continue;
    const matching = shapes.filter((shape) => branchMatchesDiscriminator(obj, shape, root));
    const pool = matching.length ? matching : shapes;
    if (pool.length === 1) return pool[0];
    // 多个候选分支同时可能命中时，只有所有分支都声明且均非必填的字段才按可选处理
    const properties: Record<string, unknown> = {};
    const required = new Set<string>();
    for (const shape of pool) {
      for (const [prop, propSchema] of Object.entries(shape.properties)) {
        if (!Object.hasOwn(properties, prop)) properties[prop] = propSchema;
      }
      for (const req of shape.required) required.add(req);
    }
    return { properties, required };
  }
  return undefined;
}

function resolveArrayItemSchema(rawSchema: unknown, index: number, root: JsonSchema): unknown {
  if (!isPlainObject(rawSchema)) return undefined;
  const schema = resolveRef(rawSchema, root, new Set());
  if (Array.isArray(schema.prefixItems) && index < schema.prefixItems.length) return schema.prefixItems[index];
  if (Array.isArray(schema.items)) return index < schema.items.length ? schema.items[index] : undefined;
  if (schema.items !== undefined) return schema.items;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (!Array.isArray(branches)) continue;
    const arrayBranch = branches.find((branch) => isPlainObject(branch) && (branch.type === "array" || branch.items !== undefined || branch.prefixItems !== undefined));
    if (arrayBranch) return resolveArrayItemSchema(arrayBranch, index, root);
  }
  return undefined;
}

function stripValue(value: unknown, schema: unknown, root: JsonSchema): unknown {
  if (Array.isArray(value)) {
    if (!value.length) return value;
    let changed = false;
    const out = value.map((item, index) => {
      const itemSchema = resolveArrayItemSchema(schema, index, root);
      const cleaned = stripValue(item, itemSchema, root);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return changed ? out : value;
  }

  if (!isPlainObject(value)) return value;
  const shape = resolveObjectShape(schema, value, root);
  if (!shape) return value;

  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(value)) {
    if (!Object.hasOwn(shape.properties, key)) {
      out[key] = rawVal;
      continue;
    }
    const propSchema = shape.properties[key];
    const isRequired = shape.required.has(key);
    if (!isRequired) {
      if (rawVal === "") {
        changed = true;
        continue;
      }
      if (rawVal === null && !schemaAllowsNull(propSchema, root)) {
        changed = true;
        continue;
      }
      // 可选字段填了 schema 声明的默认值，等价于没填（模型常把所有可选参数都填满）
      const resolvedProp = isPlainObject(propSchema) ? resolveRef(propSchema, root, new Set()) : undefined;
      if (resolvedProp && Object.hasOwn(resolvedProp, "default") && sameAsDefault(rawVal, resolvedProp.default)) {
        changed = true;
        continue;
      }
    }
    const cleaned = stripValue(rawVal, propSchema, root);
    if (cleaned !== rawVal) changed = true;
    // 可选的嵌套对象原本有字段、去掉里面的空可选值后变空了，等价于整个嵌套对象没填
    if (!isRequired && isPlainObject(rawVal) && Object.keys(rawVal).length > 0 && isPlainObject(cleaned) && Object.keys(cleaned).length === 0) {
      changed = true;
      continue;
    }
    out[key] = cleaned;
  }
  return changed ? out : value;
}

/**
 * 按工具的参数 JSON Schema 去掉可选字段里的空值（嵌套对象与数组元素内同理）：
 * - 空字符串 `""`、schema 不允许的 `null`、以及等于 schema 声明的 `default` 的值都当没填；
 * - 必填字段原样保留，空值照旧触发校验或工具自身报错；
 * - schema 显式允许 `null` 的字段保留 `null`（如 `check: null` 去掉检查）；
 * - 空数组 `[]` 原样保留；未声明的未知字段原样保留，不掩盖严格参数校验。
 */
export function stripEmptyOptionalArgs(args: unknown, schema: unknown): unknown {
  if (!isPlainObject(args) || !isPlainObject(schema)) return args;
  return stripValue(args, schema, schema);
}

/** 给工具包一层 prepareArguments：在引擎校验参数之前先去掉可选字段里的空值（空字符串、不允许的 null、等于 schema 默认值的值）。 */
export function stripEmptyToolArgs<T extends ToolDefinition<any, any>>(tools: T[]): T[] {
  return tools.map((tool) => {
    const prevPrepare = tool.prepareArguments;
    if (prevPrepare && wrappedPrepareFns.has(prevPrepare)) return tool;
    const prepareArguments = (args: unknown) => {
      const prepared = prevPrepare ? prevPrepare(args) : args;
      return stripEmptyOptionalArgs(prepared, tool.parameters);
    };
    wrappedPrepareFns.add(prepareArguments);
    return { ...tool, prepareArguments };
  });
}
