"use server";

import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { deleteAccount, ShopifyCancelNotConfirmed } from "@/lib/account/delete";
import { getSessionUser } from "@/lib/auth/auth";
import { db } from "@/lib/db/client";

const CONFIRM_WORD = "DELETE";

export interface DeleteAccountState {
  error?: string;
}

/** Better Auth's session cookies (plain and `__Secure-` prefixed). The session rows are gone already. */
const SESSION_COOKIES = ["session_token", "session_data", "dont_remember"].flatMap((n) => [`better-auth.${n}`, `__Secure-better-auth.${n}`]);

/**
 * useActionState action. Deletes the signed-in user's own account (the id comes from the session,
 * never from the form), after they typed DELETE. Then clears the session cookies and goes home.
 */
export async function deleteMyAccount(_prev: DeleteAccountState, formData: FormData): Promise<DeleteAccountState> {
  const user = await getSessionUser(await headers());
  if (!user) redirect(`/sign-in?next=${encodeURIComponent("/account")}`);
  if (formData.get("confirm") !== CONFIRM_WORD) return { error: `Type ${CONFIRM_WORD} to confirm.` };
  try {
    await deleteAccount(db, user.id);
  } catch (err) {
    console.error("account deletion failed:", err instanceof Error ? err.name : "unknown");
    if (err instanceof ShopifyCancelNotConfirmed) {
      return {
        error: `HUI couldn't confirm that your plan in ${err.store} was cancelled, so nothing was deleted. Try again in a minute. Or remove HUI under Apps in that store's Shopify admin, which ends the charge, then try again.`,
      };
    }
    return { error: "HUI couldn't delete your account just now (your subscription could not be cancelled). Nothing was deleted. Try again in a minute." };
  }
  const jar = await cookies();
  for (const name of SESSION_COOKIES) jar.delete(name);
  redirect("/");
}
