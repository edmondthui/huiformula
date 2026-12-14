import type Stripe from "stripe";
import { vi } from "vitest";

type FakeItem = { id: string; price: { id: string; lookup_key: string }; quantity: number };

/** Yields to the event loop so concurrent callers interleave like real network calls. */
const tick = () => new Promise<void>((r) => setTimeout(r, 1));

/**
 * In-memory Stripe for one subscription: retrieve, subscription item create/update/del and
 * prices.list by lookup key (price id = `price_<lookup key>`). Every call is async with a tick.
 */
export function fakeStripeSubscription(subId: string, baseLookupKey: string, extraQuantity = 0) {
  let n = 0;
  const items: FakeItem[] = [{ id: "si_base", price: { id: `price_${baseLookupKey}`, lookup_key: baseLookupKey }, quantity: 1 }];
  const interval = baseLookupKey.endsWith("_annual") ? "annual" : "monthly";
  const extraKey = `hui_agency_extra_site_${interval}`;
  if (extraQuantity > 0) items.push({ id: "si_extra0", price: { id: `price_${extraKey}`, lookup_key: extraKey }, quantity: extraQuantity });

  const api = {
    subscriptions: {
      retrieve: vi.fn(async (id: string) => {
        await tick();
        if (id !== subId) throw Object.assign(new Error("No such subscription"), { name: "StripeInvalidRequestError" });
        return { id, items: { data: items.map((i) => ({ ...i, price: { ...i.price } })) } };
      }),
    },
    prices: {
      list: vi.fn(async (p: { lookup_keys: string[] }) => {
        await tick();
        return { data: p.lookup_keys.map((k) => ({ id: `price_${k}`, lookup_key: k })) };
      }),
    },
    subscriptionItems: {
      create: vi.fn(async (p: { subscription: string; price: string; quantity: number; proration_behavior?: string }) => {
        await tick();
        const item = { id: `si_new${++n}`, price: { id: p.price, lookup_key: p.price.replace(/^price_/, "") }, quantity: p.quantity };
        items.push(item);
        return item;
      }),
      update: vi.fn(async (id: string, p: { quantity: number; proration_behavior?: string }) => {
        await tick();
        const item = items.find((i) => i.id === id);
        if (!item) throw new Error("No such item");
        item.quantity = p.quantity;
        return item;
      }),
      del: vi.fn(async (id: string, p?: { proration_behavior?: string }) => {
        void p;
        await tick();
        const i = items.findIndex((x) => x.id === id);
        if (i < 0) throw new Error("No such item");
        items.splice(i, 1);
        return { id, deleted: true };
      }),
    },
  };
  /** Current extra-site quantity on the fake subscription (0 when there is no item). */
  const extraSites = () => items.filter((i) => i.price.lookup_key.startsWith("hui_agency_extra_site_")).reduce((s, i) => s + i.quantity, 0);
  return { stripe: api as unknown as Stripe, api, items, extraSites };
}
