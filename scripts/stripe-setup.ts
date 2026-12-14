/**
 * Operator script: create the HUI Stripe catalog (products, prices, founding coupon). Safe to re-run.
 *
 *   STRIPE_SECRET_KEY=rk_... pnpm stripe:setup
 */
import { setupCatalog } from "@/lib/billing/catalog-setup";
import { getStripe } from "@/lib/billing/stripe";

const { priceIds, created } = await setupCatalog(getStripe());
for (const [key, id] of Object.entries(priceIds)) console.log(`${key.padEnd(34)} ${id}`);
console.log(`\nCreated ${created} new object(s).`);
