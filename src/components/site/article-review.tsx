"use client";

import { CheckCircle2, ExternalLink, XCircle } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useFormStatus } from "react-dom";
import { Badge, Detail, DetailList, INPUT, Notice, Panel, TEXT_LINK } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import {
  approve,
  markPublished,
  markUnpublished,
  reject,
  retry,
  retryMeta,
  rewrite,
  saveEdits,
  unpublish,
} from "@/app/(app)/sites/[siteId]/articles/[articleId]/actions";
import { CategoryFallback } from "@/components/site/article-category-picker";
import { ARTICLE_STATUS_BADGE } from "@/components/site/article-status";
import { articlePageCopy } from "@/lib/articles/copy";
import { PARTIAL_PUBLISH_COPY } from "@/lib/articles/types";
import type { ArticleView } from "@/lib/dashboard/article";

/** TITLE_MAX and META_MAX of the writer (src/lib/articles/write.ts, server-only); the server enforces them. */
const TITLE_LIMIT = 60;
const META_LIMIT = 155;

/** Only an absolute http(s) URL is ever rendered as the post link (the loader checks too). */
const postHref = (url: string | null): string | null => (url && /^https?:\/\/[^\s]+$/i.test(url) ? url : null);

function Submit({ children, variant = "outline", disabled }: { children: string; variant?: "default" | "outline" | "destructive"; disabled?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant={variant} disabled={disabled || pending} aria-busy={pending}>
      {children}
    </Button>
  );
}

/** A one-button form for a server action. */
function ActionButton({ action, children, variant }: { action: () => Promise<void>; children: string; variant?: "default" | "outline" | "destructive" }) {
  return (
    <form action={action}>
      <Submit variant={variant}>{children}</Submit>
    </form>
  );
}

/** Reject, with the two choices: free the topic for later, or reject the topic as well. */
function RejectChoices({ siteId, articleId }: { siteId: string; articleId: string }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm text-fog-400">Reject:</span>
      <ActionButton action={reject.bind(null, siteId, articleId, "write_again_later")}>Write again later</ActionButton>
      <ActionButton action={reject.bind(null, siteId, articleId, "reject_topic")} variant="destructive">
        Reject topic too
      </ActionButton>
    </div>
  );
}

/** Reject for a `queued` article (one whose writing never started); the server refuses while a writing run is under way. */
export function QueuedReject({ siteId, articleId }: { siteId: string; articleId: string }) {
  return <RejectChoices siteId={siteId} articleId={articleId} />;
}

/** Copy HTML and Download, for sites HUI can't publish to: the owner pastes the article in themselves. */
function ExportButtons({ html, slug }: { html: string; slug: string | null }) {
  const [copied, setCopied] = useState(false);
  const download = () => {
    const url = URL.createObjectURL(new Blob([html], { type: "text/html;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug ?? "article"}.html`;
    // In the document for the click (some browsers ignore a detached link); the URL is revoked
    // only after the download has had a chance to start.
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(html);
            setCopied(true);
          } catch {
            setCopied(false);
          }
        }}
      >
        Copy HTML
      </Button>
      <Button type="button" size="sm" variant="outline" onClick={download}>
        Download
      </Button>
      <span role="status" className="text-sm text-emerald-300">
        {copied ? "Copied" : ""}
      </span>
    </div>
  );
}

function EditForm({ siteId, view, categoryPicker }: { siteId: string; view: ArticleView; categoryPicker?: ReactNode }) {
  return (
    <details className="group rounded-xl border border-ink-700 [&_summary::-webkit-details-marker]:hidden">
      <summary className="cursor-pointer list-none px-4 py-3 text-sm font-medium text-fog-200 hover:text-fog-100">Edit</summary>
      <form action={saveEdits.bind(null, siteId, view.id)} className="grid gap-3 border-t border-ink-700 px-4 py-4">
        <label className="grid gap-1 text-xs font-medium text-fog-400">
          Title
          <input name="title" required maxLength={TITLE_LIMIT} defaultValue={view.title ?? ""} className={INPUT} />
        </label>
        <label className="grid gap-1 text-xs font-medium text-fog-400">
          Meta description
          <textarea name="metaDescription" required maxLength={META_LIMIT} rows={2} defaultValue={view.metaDescription ?? ""} className={`${INPUT} h-auto py-2`} />
        </label>
        <label className="grid gap-1 text-xs font-medium text-fog-400">
          Slug
          <input name="slug" required maxLength={75} defaultValue={view.slug ?? ""} className={`${INPUT} font-mono`} />
        </label>
        {categoryPicker ?? <CategoryFallback categoryId={view.categoryId} />}
        <label className="grid gap-1 text-xs font-medium text-fog-400">
          Body (HTML)
          <textarea name="html" required rows={16} defaultValue={view.html ?? ""} className={`${INPUT} h-auto py-2 font-mono text-xs leading-relaxed`} />
        </label>
        <p className="text-xs text-fog-500">Headings, paragraphs, lists, bold, italic and links are kept. Anything else is removed when you save.</p>
        <div>
          <Submit variant="default">Save changes</Submit>
        </div>
      </form>
    </details>
  );
}

/**
 * `categoryPicker`: the Edit form's category field, streamed in by the page (see article-category-picker).
 * A written article: notices, the actions for its status, title/meta/slug, a preview of the
 * (sanitized) body, the self-review checklist and the plan it was written from.
 */
export function ArticleReview({ siteId, view, categoryPicker }: { siteId: string; view: ArticleView; categoryPicker?: ReactNode }) {
  const { status } = view;
  const ready = status === "ready";
  const failed = status === "failed";
  const published = status === "published";
  const written = view.html !== null && view.html !== "";
  const href = postHref(view.wpPostUrl);
  const partial = published && view.onWordPress && view.publishNote === PARTIAL_PUBLISH_COPY;
  return (
    <div className="space-y-5">
      {failed && view.error ? (
        <Notice role="alert" tone="danger" action={<ActionButton action={retry.bind(null, siteId, view.id)} variant="default">Try again</ActionButton>}>
          {view.error}
        </Notice>
      ) : null}
      {/* A publish that went back to ready, or an unpublish that didn't go through: the platform's reason. */}
      {!failed && view.error ? (
        <Notice role="alert" tone="danger">
          {view.error}
        </Notice>
      ) : null}
      {view.publishNote ? (
        <Notice tone="warning" action={partial ? <ActionButton action={retryMeta.bind(null, siteId, view.id)}>Retry meta</ActionButton> : undefined}>
          {view.publishNote}
        </Notice>
      ) : null}
      {published && href ? (
        <Notice tone="success">
          <a href={href} target="_blank" rel="noopener noreferrer" className={TEXT_LINK}>
            View the post <ExternalLink aria-hidden className="inline size-3.5" />
          </a>
        </Notice>
      ) : null}

      {ready || failed ? (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-2">
            {ready && view.platform !== "manual" ? <ActionButton action={approve.bind(null, siteId, view.id)} variant="default">Approve</ActionButton> : null}
            {ready && view.platform === "manual" ? (
              <ActionButton action={markPublished.bind(null, siteId, view.id)} variant="default">
                Mark as published
              </ActionButton>
            ) : null}
            {failed && !view.error ? <ActionButton action={retry.bind(null, siteId, view.id)} variant="default">Try again</ActionButton> : null}
            {ready ? <ActionButton action={rewrite.bind(null, siteId, view.id)}>Rewrite</ActionButton> : null}
          </div>
          <RejectChoices siteId={siteId} articleId={view.id} />
        </div>
      ) : null}

      {published ? (
        <div className="flex flex-wrap items-center gap-3">
          {view.onWordPress ? (
            <>
              <ActionButton action={unpublish.bind(null, siteId, view.id)}>Unpublish</ActionButton>
              <span className="text-sm text-fog-400">{articlePageCopy(view.platform).unpublishHelp}</span>
            </>
          ) : (
            <ActionButton action={markUnpublished.bind(null, siteId, view.id)}>Mark as unpublished</ActionButton>
          )}
        </div>
      ) : null}

      {written && view.platform === "manual" && (ready || status === "published") ? <ExportButtons html={view.html!} slug={view.slug} /> : null}

      {written ? (
        <>
          <Panel title="Search listing" level={3}>
            <DetailList>
              <Detail label="Title">{view.title ?? "None"}</Detail>
              <Detail label="Meta description">{view.metaDescription ?? "None"}</Detail>
              <Detail label="Slug">
                <span className="font-mono text-xs">{view.slug ?? "None"}</span>
              </Detail>
            </DetailList>
          </Panel>

          {ready ? <EditForm siteId={siteId} view={view} categoryPicker={categoryPicker} /> : null}

          <Panel title="Preview" level={3} action={<Badge tone={ARTICLE_STATUS_BADGE[status].tone}>{ARTICLE_STATUS_BADGE[status].label}</Badge>}>
            <article className="article-preview max-w-none space-y-4 text-[15px] leading-relaxed text-fog-200 [&_a]:text-accent-400 [&_a]:underline [&_h2]:mt-6 [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-fog-100 [&_h3]:mt-4 [&_h3]:text-base [&_h3]:font-semibold [&_h3]:text-fog-100 [&_li]:ml-5 [&_ol]:list-decimal [&_ul]:list-disc">
              {view.title ? <h1 className="text-2xl font-semibold tracking-[-0.02em] text-fog-100">{view.title}</h1> : null}
              {/* Sanitized to p, h2, h3, ul, ol, li, strong, em and http(s) links by buildArticleView. */}
              <div className="space-y-4" dangerouslySetInnerHTML={{ __html: view.html! }} />
            </article>
          </Panel>
        </>
      ) : null}

      {view.checklist ? (
        <Panel title="Self-review" level={3}>
          <ul aria-label="Self-review checklist" className="space-y-2.5">
            {view.checklist.map((c) => (
              <li key={c.item} className="flex items-start gap-2.5 text-sm">
                {c.pass ? <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0 text-emerald-300" /> : <XCircle aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-300" />}
                <div className="min-w-0">
                  <p className="text-fog-100">
                    {c.item}
                    <span className="sr-only">{c.pass ? " (passed)" : " (needs a look)"}</span>
                  </p>
                  {c.note ? <p className="text-fog-400">{c.note}</p> : null}
                </div>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {view.brief ? (
        <Panel title="How HUI planned it" level={3}>
          <div className="space-y-3 text-sm">
            <p className="text-fog-200">{view.brief.angle}</p>
            {view.brief.outline.length > 0 ? (
              <ol className="space-y-1 text-fog-300">
                {view.brief.outline.map((o, i) => (
                  <li key={`${i}-${o.heading}`} className={o.level === 3 ? "pl-4 text-fog-400" : undefined}>
                    {o.heading}
                  </li>
                ))}
              </ol>
            ) : null}
          </div>
        </Panel>
      ) : null}
    </div>
  );
}
