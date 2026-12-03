import { parseRevision } from "./commerce";

const MIN_MINOR = BigInt(100);
const MAX_MINOR = BigInt(10000000);
const DECIMAL_AMOUNT = /^(?:0|[1-9][0-9]{0,5})(?:\.[0-9]{1,2})?$/;
const CANONICAL_MINOR = /^[1-9][0-9]{0,7}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const WEB_PRICE_AMOUNT_HELP = "Enter PHP 1.00 to PHP 100,000.00, with up to two decimal places.";
const DECIMAL_AMOUNT_MAX_LENGTH = 9;

export type SetWebPriceInput = { listingId: string; amountMinor: string; expectedRevision: string };

function minorAmount(input: unknown): string {
  if (typeof input !== "string" || input.length > 8 || CANONICAL_MINOR.exec(input)?.[0] !== input) {
    throw new Error(WEB_PRICE_AMOUNT_HELP);
  }
  const amount = BigInt(input);
  if (amount < MIN_MINOR || amount > MAX_MINOR) throw new Error(WEB_PRICE_AMOUNT_HELP);
  return input;
}

/** Convert author-entered PHP text without floating point, coercion or rounding. */
export function parseWebPriceAmount(input: unknown): string {
  const value = typeof input === "string" ? input.trim() : "";
  if (value.length > DECIMAL_AMOUNT_MAX_LENGTH || DECIMAL_AMOUNT.exec(value)?.[0] !== value) {
    throw new Error("Enter a PHP amount with up to two decimal places, without signs or separators.");
  }
  const [whole, fraction = ""] = value.split(".");
  return minorAmount((BigInt(whole) * BigInt(100) + BigInt(fraction.padEnd(2, "0"))).toString());
}

export function formatWebPriceAmount(input: unknown): string {
  const amount = BigInt(minorAmount(input));
  return `${amount / BigInt(100)}.${(amount % BigInt(100)).toString().padStart(2, "0")}`;
}

/** The caller supplies money and revision only; identity always comes from Auth. */
export function parseWebPriceInput(input: unknown): SetWebPriceInput {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(input))) throw new Error("Invalid web price input");
  const keys = Reflect.ownKeys(input);
  if (keys.length !== 3 || !["listingId", "amountMinor", "expectedRevision"].every(key => Object.hasOwn(input, key))) {
    throw new Error("Invalid web price fields");
  }
  const value = input as Record<string, unknown>;
  if (typeof value.listingId !== "string" || value.listingId.length !== 36 || !UUID.test(value.listingId)) {
    throw new Error("Invalid listing identity");
  }
  return {
    listingId: value.listingId.toLowerCase(),
    amountMinor: minorAmount(value.amountMinor),
    expectedRevision: parseRevision(value.expectedRevision),
  };
}
