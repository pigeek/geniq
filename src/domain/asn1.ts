// Unaligned packed encoding rules (UPER, ITU-T X.691), which RRC messages are written in (TS 38.331 §8.1). Types are
// data, so that one encoder does for all of them and a value stays readable: it is a plain object with the names of
// the specification.

/** A SEQUENCE is an object without the fields that are absent, and a CHOICE an object with the one that is chosen. */
export type Asn1Value = number | string | boolean | null | Asn1Value[] | { [name: string]: Asn1Value | undefined };

type Fields = [name: string, type: Asn1Type, optional: boolean][];
export type Asn1Type =
  | { kind: "integer"; min: number; max: number }
  | { kind: "enum"; names: string[]; extensible: boolean }
  | { kind: "bits"; size: number }
  | { kind: "boolean" }
  | { kind: "null" }
  | { kind: "unused" }
  /** `additions`: the groups in [[ ]] after the extension marker. Undefined without a marker. */
  | { kind: "sequence"; fields: Fields; additions?: Fields[] }
  | { kind: "list"; of: Asn1Type; min: number; max: number }
  | { kind: "choice"; options: [name: string, type: Asn1Type][] };

/** A name that ends in "?" is OPTIONAL. */
type Named = Record<string, Asn1Type>;
const fieldsOf = (named: Named): Fields =>
  Object.entries(named).map(([name, type]) => [name.replace("?", ""), type, name.endsWith("?")]);

export const integer = (min: number, max: number): Asn1Type => ({ kind: "integer", min, max });
export const oneOf = (names: string): Asn1Type => ({ kind: "enum", names: names.split(" "), extensible: false });
export const extensibleOneOf = (names: string): Asn1Type => ({ kind: "enum", names: names.split(" "), extensible: true });
export const bitString = (size: number): Asn1Type => ({ kind: "bits", size });
export const BOOLEAN: Asn1Type = { kind: "boolean" };
export const NULL: Asn1Type = { kind: "null" };
/** ENUMERATED {true}: being there is all it says. */
export const TRUE = oneOf("true");
/** An optional field that geniq never sends. Only its presence bit counts. */
export const UNUSED: Asn1Type = { kind: "unused" };
export const sequence = (named: Named): Asn1Type => ({ kind: "sequence", fields: fieldsOf(named) });
/** A SEQUENCE with an extension marker, and what was added after it. */
export const extensible = (named: Named, ...additions: Named[]): Asn1Type => ({
  kind: "sequence", fields: fieldsOf(named), additions: additions.map(fieldsOf),
});
export const listOf = (of: Asn1Type, min: number, max: number): Asn1Type => ({ kind: "list", of, min, max });
export const choice = (named: Named): Asn1Type => ({ kind: "choice", options: Object.entries(named) });
export const setupRelease = (type: Asn1Type): Asn1Type => choice({ release: NULL, setup: type });

/** A value that its type does not have. */
export class Asn1Error extends Error {
  path: string;
  constructor(path: string, message: string) {
    super(`${path}: ${message}`);
    this.path = path;
  }
}

class Bits {
  list: number[] = [];
  /** `width` can be more than 32. */
  add(value: number, width: number) {
    for (let i = width - 1; i >= 0; i--) this.list.push(Math.floor(value / 2 ** i) % 2);
  }
  /** Up to a whole number of octets, and one at least (X.691 §11.1). */
  octets(): number[] {
    const padded = [...this.list];
    while (padded.length === 0 || padded.length % 8) padded.push(0);
    return Array.from({ length: padded.length / 8 }, (_, i) => padded.slice(8 * i, 8 * i + 8).reduce((acc, bit) => acc * 2 + bit, 0));
  }
}

const widthOf = (count: number) => (count > 1 ? Math.ceil(Math.log2(count)) : 0);
const isObject = (value: Asn1Value | undefined): value is { [name: string]: Asn1Value | undefined } =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function writeFields(out: Bits, fields: Fields, value: { [name: string]: Asn1Value | undefined }, path: string) {
  for (const [name, , optional] of fields) {
    if (optional) out.add(value[name] === undefined ? 0 : 1, 1);
    else if (value[name] === undefined) throw new Asn1Error(`${path}.${name}`, "is missing");
  }
  for (const [name, type] of fields) {
    const own = value[name];
    if (own !== undefined) write(out, type, own, `${path}.${name}`);
  }
}

/** An open type: its length in octets, and then the octets (X.691 §11.2 and §11.9). */
function writeOpen(out: Bits, content: Bits, path: string) {
  const octets = content.octets();
  if (octets.length < 128) out.add(octets.length, 8);
  else if (octets.length < 16384) out.add(2 ** 15 + octets.length, 16);
  else throw new Asn1Error(path, "is too long");
  for (const octet of octets) out.add(octet, 8);
}

function write(out: Bits, type: Asn1Type, value: Asn1Value, path: string) {
  const wrong = (what: string): never => {
    throw new Asn1Error(path, what);
  };
  switch (type.kind) {
    case "integer":
      if (typeof value !== "number" || !Number.isInteger(value) || value < type.min || value > type.max) {
        return wrong(`${JSON.stringify(value)} is not a whole number from ${type.min} to ${type.max}`);
      }
      return out.add(value - type.min, widthOf(type.max - type.min + 1));
    case "enum": {
      const index = type.names.indexOf(String(value));
      if (index < 0) return wrong(`${JSON.stringify(value)} is none of ${type.names.join(", ")}`);
      if (type.extensible) out.add(0, 1);
      return out.add(index, widthOf(type.names.length));
    }
    case "bits":
      if (typeof value !== "string" || !/^[01]*$/.test(value) || value.length !== type.size) return wrong(`needs ${type.size} bits`);
      for (const bit of value) out.add(Number(bit), 1);
      return;
    case "boolean":
      return out.add(value === true ? 1 : 0, 1);
    case "null":
      return;
    case "unused":
      return wrong("is not supported");
    case "list":
      if (!Array.isArray(value) || value.length < type.min || value.length > type.max) {
        return wrong(`needs ${type.min} to ${type.max} entries${Array.isArray(value) ? ` and has ${value.length}` : ""}`);
      }
      out.add(value.length - type.min, widthOf(type.max - type.min + 1));
      return value.forEach((entry, i) => write(out, type.of, entry, `${path}[${i}]`));
    case "choice": {
      const [name, own] = isObject(value) ? (Object.entries(value)[0] ?? []) : [];
      const index = type.options.findIndex(([option]) => option === name);
      if (index < 0 || own === undefined) return wrong(`needs one of ${type.options.map(([option]) => option).join(", ")}`);
      out.add(index, widthOf(type.options.length));
      return write(out, type.options[index][1], own, `${path}.${name}`);
    }
    case "sequence": {
      if (!isObject(value)) return wrong("is no sequence");
      const { fields, additions } = type;
      const known = new Set([...fields, ...(additions ?? []).flat()].map(([name]) => name));
      const stranger = Object.keys(value).find((name) => value[name] !== undefined && !known.has(name));
      if (stranger) return wrong(`has no field ${stranger}`);
      const used = (additions ?? []).map((group) => group.some(([name]) => value[name] !== undefined));
      if (additions) out.add(used.some(Boolean) ? 1 : 0, 1);
      writeFields(out, fields, value, path);
      if (!used.some(Boolean)) return;
      // How many additions there are, as a normally small length, and which of them follow (X.691 §19.7 to §19.9).
      out.add(used.length - 1, 7);
      for (const on of used) out.add(on ? 1 : 0, 1);
      additions?.forEach((group, i) => {
        if (!used[i]) return;
        const content = new Bits();
        writeFields(content, group, value, path);
        writeOpen(out, content, path);
      });
    }
  }
}

/** The encoding as hex. Throws `Asn1Error` for a value that the type does not have. */
export function encodeUper(type: Asn1Type, value: Asn1Value, name: string): string {
  const out = new Bits();
  write(out, type, value, name);
  return out.octets().map((octet) => octet.toString(16).padStart(2, "0")).join("");
}

/** A value in the notation of ASN.1, for reading. */
export function describeValue(value: Asn1Value | undefined, indent = ""): string {
  const deeper = `${indent}  `;
  if (value === null) return "NULL";
  if (Array.isArray(value) && value.every((v) => typeof v === "number")) return `{ ${value.join(", ")} }`;
  if (Array.isArray(value)) return `{\n${value.map((v) => deeper + describeValue(v, deeper)).join(",\n")}\n${indent}}`;
  if (isObject(value)) {
    const fields = Object.entries(value).filter(([, v]) => v !== undefined);
    return fields.length === 0 ? "{}" : `{\n${fields.map(([k, v]) => `${deeper}${k} ${describeValue(v, deeper)}`).join(",\n")}\n${indent}}`;
  }
  return String(value);
}
