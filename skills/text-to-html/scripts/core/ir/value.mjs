import { createHash } from "node:crypto";

export class SlideIRError extends Error {
  constructor(code, path, detail = "") {
    super(code + " at " + (path || "/") + (detail && ": " + detail));
    Object.assign(this, { name: "SlideIRError", code, path });
  }
}

export function requireIR(ok, code, path, detail) {
  if (!ok) throw new SlideIRError(code, path, detail);
}

const maxDepth = 96;
const invalidKey = new Set(["__proto__", "constructor", "prototype"]);

export function parseIR(text) {
  // JSON.parse keeps only the last occurrence of a key, including escaped aliases.
  const stack = [];
  for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}[\]]/g)) {
    const [s] = token;
    if (s === "[" || s === "{") stack.push(new Set());
    if (s === "]" || s === "}") stack.pop();
    requireIR(stack.length <= maxDepth, "depth", "");
    if (s.endsWith(":")) {
      const key = JSON.parse(s.slice(0, -1));
      requireIR(!stack.at(-1)?.has(key), "duplicate JSON key", "", key);
      stack.at(-1)?.add(key);
    }
  }
  return JSON.parse(text);
}

// RFC 8785 uses UTF-16 key ordering, not JS enumeration order for integer keys.
function canonical(value, depth = 0) {
  requireIR(depth <= maxDepth, "depth", "");
  if (typeof value === "string") requireIR(!/[\uD800-\uDFFF]/u.test(value), "unpaired surrogate", "");
  if (value === null || ["string", "boolean"].includes(typeof value) || Number.isFinite(value)) return JSON.stringify(value);
  requireIR(typeof value === "object", "non-JSON value", "");
  const keys = Object.keys(value);
  const array = Array.isArray(value);
  requireIR(array || [Object.prototype, null].includes(Object.getPrototypeOf(value)), "non-JSON object", "");
  requireIR(Reflect.ownKeys(value).length === keys.length + Number(array), "hidden key", "");
  if (array) requireIR(keys.length === value.length && keys.every((k, i) => k === String(i)), "sparse array", "");
  else keys.sort();
  const items = keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    requireIR(!invalidKey.has(key) && Object.hasOwn(descriptor, "value"), "unsafe key", "", key);
    return (array ? "" : canonical(key) + ":") + canonical(descriptor.value, depth + 1);
  });
  return array ? "[" + items.join(",") + "]" : "{" + items.join(",") + "}";
}

const sha256 = text => createHash("sha256").update(text).digest("hex");
export const digest = value => sha256(canonical(value));

export function copyAndHash(input) {
  const bytes = canonical(typeof input === "string" ? parseIR(input) : input);
  return { ir: JSON.parse(bytes), sha256: sha256(bytes) };
}

export function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

export function jsonCopy(value) {
  return JSON.parse(canonical(value));
}
