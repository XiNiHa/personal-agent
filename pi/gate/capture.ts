import { types } from "node:util";
import { record } from "./decider.ts";

// Whether a value is JSON data and nothing else, so that its JSON text says everything it holds.
function plain(value: unknown): boolean {
  switch (typeof value) {
    case "string":
    case "boolean":
      return true;
    case "number":
      return Number.isFinite(value) && !Object.is(value, -0);
    case "object":
      break;
    default:
      return false;
  }
  if (value === null) return true;
  if (types.isProxy(value)) return false;
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) return false;
  if (Object.getOwnPropertySymbols(value).length) return false;
  const fields = Object.entries(Object.getOwnPropertyDescriptors(value));
  if (array && fields.pop()?.[0] !== "length") return false;
  return (
    fields.every(([, field]) => field.enumerable && "value" in field && plain(field.value)) &&
    (!array ||
      (fields.length === value.length && fields.every(([key], index) => key === String(index))))
  );
}

// The arguments are read back from the text that gets hashed, so the hash, the rules, the judge
// and the owner's card are all about the same thing.
//
// The host builds the argument object from the model's JSON and the gate reads it as ordinary
// data. What the gate checks is that the JSON text it hashes says everything that object holds.
// It does not defend against a host object that runs code when it is read.
export function capture(event: { input: unknown }) {
  try {
    const host = event.input;
    if (!plain(host)) throw new Error("Not JSON data");
    const json = JSON.stringify(host);
    return { host, json, input: JSON.parse(json) as unknown };
  } catch {
    throw new Error("The arguments cannot be taken as JSON data");
  }
}

function freeze(value: unknown) {
  if (typeof value !== "object" || value === null) return;
  Object.values(value).forEach(freeze);
  Object.freeze(value);
}

// A handler that runs after the gate could otherwise change what the tool runs with. Frozen, the
// host's object stays what was audited.
export function pin(host: unknown, json: string) {
  try {
    if (capture({ input: host }).json !== json) return false;
    freeze(host);
    return true;
  } catch {
    return false;
  }
}

export function replacement(host: unknown, prepared: { input: unknown }) {
  const target = record(host);
  const { json, input } = capture(prepared);
  const descriptors = Object.getOwnPropertyDescriptors(record(input));
  return {
    json,
    input,
    apply() {
      try {
        const fields = Object.values(Object.getOwnPropertyDescriptors(target));
        if (!Object.isExtensible(target) || fields.some((field) => !field.configurable))
          return false;
        for (const key of Object.getOwnPropertyNames(target)) delete target[key];
        Object.defineProperties(target, descriptors);
      } catch {
        return false;
      }
      return pin(target, json);
    },
  };
}
