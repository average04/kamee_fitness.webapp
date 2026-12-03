import { describe, expect, it } from "vitest";
import { parseMoney } from "./commerce";
import { formatWebPriceAmount, parseWebPriceAmount, parseWebPriceInput } from "./web-pricing";

const listingId = "10000000-0000-0000-0000-000000000001";
const input = { listingId, amountMinor: "49999", expectedRevision: "9007199254740993" };

describe("custom PHP price authoring", () => {
  it.each([
    ["1", "100"], ["1.0", "100"], ["1.01", "101"], ["1.10", "110"],
    ["299.50", "29950"], ["499.99", "49999"], ["100000", "10000000"],
    ["100000.00", "10000000"], [" 499.99 ", "49999"], ["\t1\n", "100"],
  ])("converts %s exactly into centavos %s", (amount, minor) => {
    expect(parseWebPriceAmount(amount)).toBe(minor);
  });

  it.each([
    "", "0", "0.99", "100000.01", "-1", "+1", "1.001", "1e3", "NaN", "Infinity",
    "1,000.00", "1,00", "01.00", "0499.99", "499.", ".99", "４９９.99", "٤٩٩.٩٩", "499．99", "9".repeat(100), null, 100,
  ])("rejects invalid UI amount %s without rounding or floating point coercion", amount => {
    expect(() => parseWebPriceAmount(amount)).toThrow();
  });

  it.each([["100", "1.00"], ["101", "1.01"], ["29950", "299.50"], ["10000000", "100000.00"]])(
    "formats canonical centavos %s for editing", (minor, amount) => {
      expect(formatWebPriceAmount(minor)).toBe(amount);
      expect(parseWebPriceAmount(formatWebPriceAmount(minor))).toBe(minor);
    },
  );

  it("keeps exact protocol amounts and revisions as strings", () => {
    expect(parseWebPriceInput(input)).toEqual(input);
  });

  it.each(["0", "99", "10000001", "-100", "+100", "0100", "100.0", "1e3", "100\n", "9".repeat(100), 100, null])(
    "rejects malformed protocol money %s", amountMinor => {
      expect(() => parseWebPriceInput({ ...input, amountMinor })).toThrow();
    },
  );

  it.each([
    { ...input, actorId: listingId }, { ...input, currency: "PHP" }, { ...input, optionId: listingId },
    { ...input, expectedRevision: "01" }, { ...input, expectedRevision: 1 },
    { ...input, listingId: listingId + "\n" }, { ...input, listingId: "not-a-listing" }, null, [],
  ])("requires the exact three-field authoring protocol", value => {
    expect(() => parseWebPriceInput(value)).toThrow();
  });

  it("does not change generic signed financial money semantics", () => {
    expect(parseMoney({ currency: "PHP", exponent: 2, minor: "-100" }).minor).toBe("-100");
    expect(parseMoney({ currency: "PHP", exponent: 2, minor: "0" }).minor).toBe("0");
  });
});
