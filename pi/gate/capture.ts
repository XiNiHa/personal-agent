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
  const array = Array.isArray(value);
  if (Object.getPrototypeOf(value) !== (array ? Array.prototype : Object.prototype)) return false;
  if (Object.getOwnPropertySymbols(value).length) return false;
  if (!array) return Object.values(value).every(plain);
  const keys = Object.keys(value);
  return (
    keys.length === value.length &&
    keys.every((key, index) => key === String(index)) &&
    value.every(plain)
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

export function replacement(host: unknown, prepared: { input: unknown }) {
  const target = record(host);
  const { json, input } = capture(prepared);
  const descriptors = Object.getOwnPropertyDescriptors(record(input));
  if (
    !Object.isExtensible(target) ||
    Object.values(Object.getOwnPropertyDescriptors(target)).some((field) => !field.configurable)
  )
    throw new Error("Tool input cannot be replaced");
  return {
    json,
    input,
    apply() {
      for (const key of Object.getOwnPropertyNames(target)) delete target[key];
      Object.defineProperties(target, descriptors);
    },
  };
}
