import { describe, expect, it } from "vitest";
import {
  Asn1Error, BOOLEAN, NULL, UNUSED, bitString, choice, describeValue, encodeUper, extensible, extensibleOneOf, integer, listOf, oneOf, sequence,
  setupRelease, type Asn1Type, type Asn1Value,
} from "./asn1";

/** The bits of a value, without the ones that fill up its last octet. */
const bits = (type: Asn1Type, value: Asn1Value, count: number) =>
  [...encodeUper(type, value, "x")].map((h) => parseInt(h, 16).toString(2).padStart(4, "0")).join("").slice(0, count);

// Expected values are worked out by hand from ITU-T X.691, the unaligned variant.
describe("unaligned packed encoding", () => {
  it("writes a number as what it is above the lowest, in as few bits as the range needs (§11.5)", () => {
    expect(bits(integer(0, 7), 5, 3)).toBe("101");
    expect(bits(integer(-140, -44), -140, 7)).toBe("0000000");
    expect(bits(integer(-202, -60), -60, 8)).toBe("10001110");
    expect(encodeUper(integer(3, 3), 3, "x")).toBe("00"); // no bits, and a message is one octet at least (§11.1)
  });

  it("numbers the values of an enumeration in their order, spares and all (§14)", () => {
    expect(bits(oneOf("n1 n2 n4 spare"), "n4", 2)).toBe("10");
    expect(bits(extensibleOneOf("a b c"), "b", 3)).toBe("001");
  });

  it("begins a sequence with a bit for each optional field (§19)", () => {
    const type = sequence({ "a?": integer(0, 3), b: BOOLEAN, "c?": UNUSED, "d?": NULL });
    expect(bits(type, { a: 2, b: true, d: null }, 6)).toBe("101" + "10" + "1");
    expect(bits(type, { b: false }, 4)).toBe("000" + "0");
  });

  it("puts each addition in octets of its own, with their number before them (§19.7 to §19.9)", () => {
    const type = extensible({ a: BOOLEAN }, { "b?": integer(0, 15), "c?": UNUSED }, { "d?": BOOLEAN });
    // No additions: the extension bit is 0.
    expect(bits(type, { a: true }, 2)).toBe("0" + "1");
    // Two groups are known: 1 as a small number (0 000001), then which are there, then one octet: 10 0101 and two bits to fill it.
    expect(bits(type, { a: true, b: 5 }, 2 + 7 + 2 + 8 + 8)).toBe("1" + "1" + "0000001" + "10" + "00000001" + "10010100");
    expect(bits(type, { a: false, d: true }, 2 + 7 + 2 + 8 + 8)).toBe("1" + "0" + "0000001" + "01" + "00000001" + "11000000");
  });

  it("writes the length of a list only where it can differ (§20)", () => {
    expect(bits(listOf(integer(0, 3), 1, 4), [3, 0], 6)).toBe("01" + "11" + "00");
    expect(bits(listOf(integer(0, 9), 3, 3), [1, 2, 3], 12)).toBe("000100100011");
  });

  it("says which alternative of a choice it is (§23)", () => {
    const type = choice({ sl1: NULL, sl2: integer(0, 1), sl4: integer(0, 3) });
    expect(bits(type, { sl1: null }, 2)).toBe("00");
    expect(bits(type, { sl4: 3 }, 4)).toBe("1011");
    expect(bits(setupRelease(BOOLEAN), { setup: true }, 2)).toBe("11");
  });

  it("writes bit strings of a fixed size as they are (§16)", () => {
    expect(encodeUper(bitString(14), "10000000000001", "x")).toBe("8004");
  });

  it("says where a value is that does not fit", () => {
    const type = sequence({ outer: sequence({ n: integer(0, 7) }) });
    const failure = (value: Asn1Value) => {
      try {
        encodeUper(type, value, "SIB");
      } catch (error) {
        return error instanceof Asn1Error ? error.path : error;
      }
    };
    expect(failure({ outer: { n: 8 } })).toMatch(/outer\.n$/);
    expect(failure({ outer: { n: 1.5 } })).toMatch(/outer\.n$/);
    expect(failure({ outer: {} })).toMatch(/outer\.n$/);
    // A field that no type has would be lost without a word.
    expect(failure({ outer: { n: 1, m: 2 } })).toBeDefined();
    expect(() => encodeUper(listOf(BOOLEAN, 1, 2), [], "x")).toThrow(Asn1Error);
    expect(() => encodeUper(bitString(3), "10", "x")).toThrow(Asn1Error);
    expect(() => encodeUper(choice({ a: NULL }), { b: null }, "x")).toThrow(Asn1Error);
    expect(() => encodeUper(sequence({ "a?": UNUSED }), { a: 1 }, "x")).toThrow(Asn1Error);
  });

  it("prints a value for reading", () => {
    expect(describeValue({ mcc: [0, 0, 1], sl1: null, left: undefined, in: { a: "ms10" } })).toBe("{\n  mcc { 0, 0, 1 },\n  sl1 NULL,\n  in {\n    a ms10\n  }\n}");
  });
});
