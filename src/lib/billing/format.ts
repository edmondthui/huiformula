/** Whole-dollar price text from cents, e.g. 129000 -> "$1,290". Shared by the pricing page and the FAQ. */
export const usd = (cents: number): string => `$${(cents / 100).toLocaleString("en-US")}`;
