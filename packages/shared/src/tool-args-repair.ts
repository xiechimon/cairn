export const INVALID_ARGUMENT_STREAK_CAP = 3;

const RECEIVED_MARKER = '\n\nReceived arguments:\n';
const MAX_RAW_ARGUMENT_CHARS = 256 * 1024;

const JSON_ESCAPE = new Set(['"', '\\', '/', 'b', 'f', 'n', 'r', 't']);
const VALUE_START = new Set('-+.0123456789tfnTFN');
const LITERAL_ALIASES: Record<string, string> = {
  True: 'true',
  False: 'false',
  None: 'null',
  undefined: 'null',
};

export function argumentsErrorText(argumentsError: string): string | undefined {
  const index = argumentsError.indexOf(RECEIVED_MARKER);
  return index === -1 ? undefined : argumentsError.slice(index + RECEIVED_MARKER.length);
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function isControl(char: string): boolean {
  const code = char.codePointAt(0);
  return code !== undefined && code <= 0x1f;
}

function escapedControl(char: string): string {
  switch (char) {
    case '\b':
      return '\\b';
    case '\f':
      return '\\f';
    case '\n':
      return '\\n';
    case '\r':
      return '\\r';
    case '\t':
      return '\\t';
    default:
      return `\\u${char.codePointAt(0)?.toString(16).padStart(4, '0') ?? '0000'}`;
  }
}

function isBoundary(char: string | undefined): boolean {
  return char === undefined || char === ',' || char === '}' || char === ']' || /\s/.test(char);
}

function normalizeJsonText(raw: string): string {
  let out = '';
  let lastComma = -1;
  let state: 'outside' | 'double' | 'single' = 'outside';
  const stack: string[] = [];
  let i = 0;

  while (i < raw.length) {
    const char = raw[i];
    if (char === undefined) break;
    if (state !== 'outside') {
      const close = state === 'double' ? '"' : "'";
      if (char === close) {
        out += '"';
        state = 'outside';
      } else if (state === 'single' && char === '"') {
        out += '\\"';
      } else if (char === '\\') {
        const next = raw[i + 1];
        if (state === 'single' && next === "'") {
          out += "'";
          i += 1;
        } else if (next === undefined) {
          out += '\\\\';
        } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
          out += `\\u${raw.slice(i + 2, i + 6)}`;
          i += 5;
        } else if (JSON_ESCAPE.has(next)) {
          out += `\\${next}`;
          i += 1;
        } else {
          out += '\\\\';
        }
      } else {
        out += isControl(char) ? escapedControl(char) : char;
      }
      i += 1;
      continue;
    }
    if (char === '"') {
      out += char;
      state = 'double';
      i += 1;
      continue;
    }
    if (char === "'") {
      out += '"';
      state = 'single';
      i += 1;
      continue;
    }
    if (/\s/.test(char)) {
      out += char;
      i += 1;
      continue;
    }
    if (char === '{' || char === '[') {
      stack.push(char);
      out += char;
      i += 1;
      continue;
    }
    if (char === '}' || char === ']') {
      const open = stack.pop();
      if (open !== undefined && open !== (char === '}' ? '{' : '[')) return raw;
      if (lastComma !== -1 && out.slice(lastComma).trim() === ',') out = out.slice(0, lastComma);
      out += char;
      i += 1;
      continue;
    }
    if (char === ',') {
      lastComma = out.length;
      out += char;
      i += 1;
      continue;
    }
    if (char === ':') {
      out += char;
      i += 1;
      continue;
    }
    if (VALUE_START.has(char)) {
      const literal = /^(true|false|null)\b/.exec(raw.slice(i));
      if (literal !== null) {
        out += literal[0];
        i += literal[0].length;
        continue;
      }
      const alias = /^(True|False|None|undefined)\b/.exec(raw.slice(i));
      if (alias !== null) {
        out += LITERAL_ALIASES[alias[0]];
        i += alias[0].length;
        continue;
      }
      const number = /^[-+]?\d*\.?\d+([eE][-+]?\d+)?/.exec(raw.slice(i));
      if (number !== null && isBoundary(raw[i + number[0].length])) {
        out += number[0];
        i += number[0].length;
        continue;
      }
    }
    let end = i;
    while (end < raw.length && raw[end] !== ',' && raw[end] !== '}' && raw[end] !== ']') end += 1;
    const token = raw.slice(i, end).trim();
    out += LITERAL_ALIASES[token] ?? JSON.stringify(token);
    i = end;
  }
  if (state !== 'outside') out += '"';
  while (stack.length > 0) out += stack.pop() === '{' ? '}' : ']';
  return out;
}

export function repairToolCallArguments(raw: string): Record<string, unknown> | undefined {
  if (raw.length > MAX_RAW_ARGUMENT_CHARS) return undefined;
  const direct = parseObject(raw);
  if (direct !== undefined) return direct;
  return parseObject(normalizeJsonText(raw));
}

type JsonObject = Record<string, unknown>;

interface ObjectShape {
  properties: JsonObject;
  required: readonly string[];
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectShape(schema: unknown): ObjectShape | undefined {
  if (!isJsonObject(schema) || schema.type !== 'object' || !isJsonObject(schema.properties))
    return undefined;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  return { properties: schema.properties, required };
}

function itemShape(schema: unknown): ObjectShape | undefined {
  return isJsonObject(schema) && schema.type === 'array' ? objectShape(schema.items) : undefined;
}

function isWhole(item: JsonObject, required: readonly string[]): boolean {
  return required.every((key) => item[key] !== undefined);
}

function joinScatteredItems(
  items: readonly unknown[],
  required: readonly string[],
): readonly unknown[] {
  if (required.length === 0 || !items.every(isJsonObject)) return items;
  if (items.every((item) => isWhole(item, required))) return items;
  const joined: JsonObject[] = [];
  for (const item of items) {
    const last = joined.at(-1);
    if (last !== undefined && Object.keys(item).every((key) => !Object.hasOwn(last, key)))
      joined[joined.length - 1] = { ...last, ...item };
    else joined.push(item);
  }
  return joined.every((item) => isWhole(item, required)) ? joined : items;
}

function returnStrayItem(value: JsonObject, shape: ObjectShape, schema: unknown): JsonObject {
  if ((schema as JsonObject).additionalProperties === false) return value;
  const stray = Object.keys(value).filter((key) => !Object.hasOwn(shape.properties, key));
  if (stray.length === 0) return value;
  const lists = Object.keys(shape.properties).filter((name) => {
    const item = itemShape(shape.properties[name]);
    return (
      item !== undefined &&
      item.required.length > 0 &&
      Array.isArray(value[name]) &&
      stray.every((key) => Object.hasOwn(item.properties, key)) &&
      item.required.every((key) => stray.includes(key))
    );
  });
  const [list] = lists;
  if (list === undefined || lists.length !== 1) return value;
  const kept = Object.entries(value).filter(([key]) => !stray.includes(key));
  const item = Object.fromEntries(stray.map((key) => [key, value[key]]));
  return { ...Object.fromEntries(kept), [list]: [...(value[list] as unknown[]), item] };
}

export function repairScatteredToolArguments(value: unknown, schema: unknown): unknown {
  if (Array.isArray(value)) {
    const shape = itemShape(schema);
    if (shape === undefined) return value;
    const items = joinScatteredItems(value, shape.required).map((item) =>
      repairScatteredToolArguments(item, (schema as JsonObject).items),
    );
    return items.length === value.length && items.every((item, index) => item === value[index])
      ? value
      : items;
  }
  const shape = objectShape(schema);
  if (shape === undefined || !isJsonObject(value)) return value;
  let repaired = value;
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(shape.properties, key)) continue;
    const next = repairScatteredToolArguments(child, shape.properties[key]);
    if (next !== child) repaired = { ...repaired, [key]: next };
  }
  return returnStrayItem(repaired, shape, schema);
}
