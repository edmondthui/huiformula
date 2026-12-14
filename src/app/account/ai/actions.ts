"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { deleteCredential, saveCredential } from "@/lib/ai/credentials";
import type { ProviderId } from "@/lib/ai/providers";
import { getSessionUser } from "@/lib/auth/auth";
import { isBetaUser } from "@/lib/beta";
import { db } from "@/lib/db/client";

const PAGE = "/account/ai";
const PROVIDERS: readonly ProviderId[] = ["anthropic", "google", "openai", "openai_compatible"];

export interface SaveAiKeyState {
  /** Sanitized provider error, shown in place; never put in the URL. */
  error?: string;
}

/** Session and beta re-check for every action. Non-beta users go back to the (locked) page. */
async function requireBeta(): Promise<string> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent(PAGE)}`);
  if (!isBetaUser(user.email)) redirect(PAGE);
  return user.id;
}

const text = (f: FormData, k: string): string => {
  const v = f.get(k);
  return typeof v === "string" ? v : "";
};

/** useActionState action. Invalid input: ?ai=invalid. Provider rejection: returned as state. Success: ?ai=saved. */
export async function saveAiKey(_prev: SaveAiKeyState, formData: FormData): Promise<SaveAiKeyState> {
  const accountId = await requireBeta();
  const provider = text(formData, "provider");
  if (!PROVIDERS.includes(provider as ProviderId)) redirect(`${PAGE}?ai=invalid`);

  const capRaw = text(formData, "monthlyTokenCap").trim();
  if (capRaw !== "" && !/^\d{1,12}$/.test(capRaw)) redirect(`${PAGE}?ai=invalid`);

  const result = await saveCredential(db, accountId, {
    provider: provider as ProviderId,
    model: text(formData, "model"),
    writerModel: text(formData, "writerModel"),
    baseUrl: text(formData, "baseUrl"),
    apiKey: text(formData, "apiKey"),
    monthlyTokenCap: capRaw === "" ? null : Number(capRaw),
  });
  if (!result.ok) return { error: result.error };
  redirect(`${PAGE}?ai=saved`);
}

export async function removeAiKey(): Promise<void> {
  const accountId = await requireBeta();
  await deleteCredential(db, accountId);
  redirect(`${PAGE}?ai=removed`);
}
