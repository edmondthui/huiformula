"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { deleteCredential, saveCredential, testCredential } from "@/lib/ai/credentials";
import type { ProviderId } from "@/lib/ai/providers";
import { getSessionUser } from "@/lib/auth/auth";
import { aiKeyAllowed } from "@/lib/billing/entitlement";
import { db } from "@/lib/db/client";

const PAGE = "/account/ai";
const MAX_TOKEN_CAP = 1_000_000_000;
const PROVIDERS: readonly ProviderId[] = ["anthropic", "google", "openai", "openai_compatible"];

export interface SaveAiKeyState {
  /** Sanitized provider error, shown in place; never put in the URL. */
  error?: string;
}

/**
 * Session and access re-check for every action: a paid account, or one with a site whose store
 * pays through Shopify (`aiKeyAllowed`). Anyone else goes back to the (locked) page.
 */
async function requirePaid(): Promise<string> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(PAGE)}`);
  if (!(await aiKeyAllowed(db, user))) redirect(PAGE);
  return user.id;
}

const text = (f: FormData, k: string): string => {
  const v = f.get(k);
  return typeof v === "string" ? v : "";
};

/** useActionState action. Invalid input: ?ai=invalid. Provider rejection: returned as state. Success: ?ai=saved. */
export async function saveAiKey(_prev: SaveAiKeyState, formData: FormData): Promise<SaveAiKeyState> {
  const accountId = await requirePaid();
  const provider = text(formData, "provider");
  if (!PROVIDERS.includes(provider as ProviderId)) redirect(`${PAGE}?ai=invalid`);

  const model = text(formData, "model").trim();
  const writerModel = text(formData, "writerModel").trim();
  const baseUrl = text(formData, "baseUrl").trim();
  const apiKey = text(formData, "apiKey").trim();
  if (model.length > 200 || writerModel.length > 200 || baseUrl.length > 300 || apiKey.length > 500) {
    redirect(`${PAGE}?ai=invalid`);
  }

  // The column is a Postgres integer; keep well under its 2,147,483,647 ceiling.
  const capRaw = text(formData, "monthlyTokenCap").trim();
  if (capRaw !== "" && (!/^\d{1,12}$/.test(capRaw) || Number(capRaw) > MAX_TOKEN_CAP)) redirect(`${PAGE}?ai=invalid`);

  const result = await saveCredential(db, accountId, {
    provider: provider as ProviderId,
    model,
    writerModel,
    baseUrl,
    apiKey,
    monthlyTokenCap: capRaw === "" ? null : Number(capRaw),
    autoModels: formData.get("autoModels") === "on",
  });
  if (!result.ok) return { error: result.error };
  redirect(`${PAGE}?ai=saved`);
}

export async function removeAiKey(): Promise<void> {
  const accountId = await requirePaid();
  await deleteCredential(db, accountId);
  redirect(`${PAGE}?ai=removed`);
}

export type TestAiKeyResult = { ok: true } | { ok: false; error: string };

/**
 * "Test key": checks a key the owner typed against the chosen provider before anything is saved,
 * so the form can unlock model choice. One tiny request; nothing stored; the key never comes back.
 */
export async function testAiKey(input: { provider: string; apiKey: string; baseUrl?: string; model?: string }): Promise<TestAiKeyResult> {
  await requirePaid();
  const provider = typeof input?.provider === "string" ? input.provider : "";
  const apiKey = typeof input?.apiKey === "string" ? input.apiKey : "";
  const baseUrl = typeof input?.baseUrl === "string" ? input.baseUrl : "";
  const model = typeof input?.model === "string" ? input.model : "";
  if (!PROVIDERS.includes(provider as ProviderId) || apiKey.length > 500 || baseUrl.length > 300 || model.length > 200) {
    return { ok: false, error: "Those settings were not valid." };
  }
  return testCredential({ provider: provider as ProviderId, apiKey, baseUrl, model });
}
