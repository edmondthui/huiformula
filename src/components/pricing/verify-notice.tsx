/** Shown when `startCheckout` bounces an unverified owner back to /pricing?billing=verify. */
export async function VerifyNotice({ searchParams }: { searchParams: Promise<{ billing?: string }> }) {
  const { billing } = await searchParams;
  if (billing !== "verify") return null;
  return (
    <p role="status" className="card-hairline glass mt-8 rounded-2xl px-5 py-4 short:mt-4 text-sm font-medium text-accent-300">
      Verify your email first, then pick a plan.
    </p>
  );
}
