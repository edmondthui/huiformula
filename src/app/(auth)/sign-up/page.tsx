import { connection } from "next/server";
import { Suspense } from "react";
import { AuthForm } from "@/components/auth-form";
import { isGoogleConfigured } from "@/lib/auth/google";

/** Reads the env at request time (not at build), passing the form only a boolean. */
async function Form() {
  await connection();
  return <AuthForm mode="sign-up" googleEnabled={isGoogleConfigured()} />;
}

export default function Page() {
  return (
    <Suspense>
      <Form />
    </Suspense>
  );
}
