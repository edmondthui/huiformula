"use client";

import { useActionState } from "react";
import { saveWritingSettings } from "@/app/(app)/sites/[siteId]/settings/actions";
import { INPUT, SELECT, SWITCH } from "@/components/app/ui";
import { Button } from "@/components/ui/button";

export const INTERVIEW_HELP = "Off means HUI drafts one article a day from your accepted topics.";

/**
 * Settings → Writing: interview first or draft by itself, what Approve creates (a WordPress draft,
 * or on a Shopify store a hidden blog post), and the article language (empty = the site's own,
 * shown as the placeholder).
 */
export function WritingSettings({
  siteId,
  interviewsEnabled,
  articlePublishStatus,
  articleLanguage,
  detectedLanguage,
  shopify = false,
}: {
  siteId: string;
  interviewsEnabled: boolean;
  articlePublishStatus: "draft" | "publish";
  articleLanguage: string | null;
  detectedLanguage: string;
  /** The site is linked to a Shopify store: "draft" means a hidden blog post there. */
  shopify?: boolean;
}) {
  const [, action, pending] = useActionState(async (_prev: null, formData: FormData) => {
    await saveWritingSettings(siteId, {
      interviewsEnabled: formData.get("interviewsEnabled") === "on",
      articlePublishStatus: formData.get("articlePublishStatus") === "publish" ? "publish" : "draft",
      articleLanguage: String(formData.get("articleLanguage") ?? "").trim() || null,
    });
    return null;
  }, null);

  return (
    <form action={action} className="space-y-5 rounded-2xl border border-ink-700 bg-ink-900 px-5 py-5">
      <label className="flex cursor-pointer items-start justify-between gap-4 text-sm text-fog-100">
        <span className="space-y-0.5">
          <span className="block font-medium">Interview me before each article</span>
          <span className="block text-[13px] text-fog-400">{INTERVIEW_HELP}</span>
        </span>
        <input type="checkbox" role="switch" name="interviewsEnabled" defaultChecked={interviewsEnabled} className={SWITCH} />
      </label>
      <div className="space-y-1.5">
        <label htmlFor="article-publish-status" className="block text-sm font-medium text-fog-100">When you approve an article</label>
        <select id="article-publish-status" name="articlePublishStatus" defaultValue={articlePublishStatus} className={`${SELECT} w-full sm:w-72`}>
          <option value="draft">{shopify ? "Save as a hidden blog post" : "Save as a WordPress draft"}</option>
          <option value="publish">Publish right away</option>
        </select>
      </div>
      <div className="space-y-1.5">
        <label htmlFor="article-language" className="block text-sm font-medium text-fog-100">Article language</label>
        <input
          id="article-language"
          name="articleLanguage"
          defaultValue={articleLanguage ?? ""}
          placeholder={detectedLanguage}
          maxLength={35}
          autoComplete="off"
          spellCheck={false}
          className={`${INPUT} w-full sm:w-72`}
        />
        <p className="text-[13px] text-fog-400">A language code such as en, es or pt-BR. Leave it empty to use your site&apos;s language.</p>
      </div>
      <Button type="submit" size="nav" disabled={pending}>{pending ? "Saving" : "Save writing settings"}</Button>
    </form>
  );
}
