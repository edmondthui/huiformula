import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { Badge, Notice, Panel, TEXT_LINK } from "@/components/app/ui";
import { ArticleChat, ChatTranscript } from "@/components/site/article-chat";
import { ArticleProgress } from "@/components/site/article-progress";
import { CategoryFallback, CategorySelect } from "@/components/site/article-category-picker";
import { ArticleReview, QueuedReject } from "@/components/site/article-review";
import { ARTICLE_STATUS_BADGE } from "@/components/site/article-status";
import { AutoRefresh } from "@/components/site/auto-refresh";
import { GatedTab } from "@/components/site/gated-tab";
import { IntentBadge } from "@/components/site/intent-badge";
import { articlePageCopy, type ArticlePageCopy } from "@/lib/articles/copy";
import { enqueueBuildVoice } from "@/lib/articles/enqueue";
import { PARTIAL_PUBLISH_COPY } from "@/lib/articles/types";
import { articleCategories, buildArticleView, voiceWait, type ArticleView } from "@/lib/dashboard/article";
import { db } from "@/lib/db/client";

type Query = { [key: string]: string | string[] | undefined };

/** One plain message per `?q=` result code from the article actions; the ones naming the platform come from `platformFlash`. */
const FLASH: Record<string, { text: string; error?: boolean }> = {
  writing: { text: "HUI is writing your article." },
  reply_running: { text: "HUI is still replying. Write it once the reply has finished.", error: true },
  not_started: { text: "That didn't start. Try again.", error: true },
  paused: { text: "This site is paused, so HUI isn't writing articles for it.", error: true },
  saved: { text: "Changes saved." },
  invalid_edit: { text: "Give the article a title (up to 60 characters), a meta description (up to 155), a slug and a body.", error: true },
  not_editable: { text: "This article can't be edited right now.", error: true },
  not_discardable: { text: "Only an interview in progress can be discarded.", error: true },
  not_rejectable: { text: "This article can't be rejected right now.", error: true },
  not_retryable: { text: "This article isn't waiting to be tried again.", error: true },
  not_rewritable: { text: "Only an article ready for review can be rewritten.", error: true },
  not_approvable: { text: "Only an article ready for review can be approved.", error: true },
  retrying_meta: { text: "HUI is setting the meta description again. Refresh in a moment to see it done." },
  not_partial: { text: "This article's meta description doesn't need another try.", error: true },
  marked_published: { text: "Marked as published." },
  marked_unpublished: { text: "Marked as unpublished. You can edit it and publish it again." },
  not_markable: { text: "This article can't be marked that way right now.", error: true },
};

function platformFlash(copy: ArticlePageCopy): Record<string, { text: string; error?: boolean }> {
  return {
    publishing: { text: copy.flashPublishing },
    not_connected: { text: copy.flashNotConnected, error: true },
    unpublishing: { text: copy.flashUnpublishing },
    not_unpublishable: { text: copy.flashNotUnpublishable, error: true },
  };
}

/** Flashes for work still under way: shown only while the article hasn't moved on, so a refresh never shows a stale one. */
function stillPending(code: string, view: ArticleView): boolean {
  if (code === "unpublishing") return view.status === "published" && view.onWordPress && view.error === null;
  if (code === "retrying_meta") return view.status === "published" && view.publishNote === PARTIAL_PUBLISH_COPY;
  return true;
}

export default function ArticlePage(props: PageProps<"/sites/[siteId]/articles/[articleId]">) {
  return (
    <Suspense fallback={<p role="status" className="text-muted-foreground">Loading.</p>}>
      <GatedTab params={props.params} slug="articles" title="Article">
        <ArticleContent params={props.params} searchParams={props.searchParams} />
      </GatedTab>
    </Suspense>
  );
}

/**
 * Whether the chat waits for the site's voice before its opening question (only on an empty
 * transcript). Starts the `build-voice` run when none is under way; a failed hand-off lets the
 * interview go ahead without a voice.
 */
async function voicePending(siteId: string, view: ArticleView): Promise<boolean> {
  if (view.status !== "interviewing" || view.messages.length > 0 || view.voiceBuilt) return false;
  const voice = await voiceWait(db, siteId, view.id);
  if (!voice.wait) return false;
  if (voice.start) {
    try {
      await enqueueBuildVoice(siteId, voice.start);
    } catch (err) {
      console.error("build voice hand-off failed:", err instanceof Error ? err.name : "unknown error");
      return false;
    }
  }
  return true;
}

/** The site's categories (blogs on Shopify) for the Edit form (at most CATEGORIES_TIMEOUT_MS); the chosen one is kept when they don't come. */
async function CategoryPicker({ siteId, categoryId, platform }: { siteId: string; categoryId: number | null; platform: ArticleView["platform"] }) {
  const categories = await articleCategories(db, siteId);
  return categories ? <CategorySelect categories={categories} categoryId={categoryId} platform={platform} /> : <CategoryFallback categoryId={categoryId} />;
}

/** Rendered inside the Articles `GatedTab`, so only for a paid owner of the site. */
async function ArticleContent({ params, searchParams }: { params: Promise<{ siteId: string; articleId: string }>; searchParams: Promise<Query> }) {
  const [{ siteId, articleId }, query] = await Promise.all([params, searchParams]);
  const view = await buildArticleView(db, siteId, articleId);
  if (!view) notFound();
  // The Edit form's category picker, streamed in its own boundary: the site can be slow, the article isn't.
  const categoryPicker =
    view.status === "ready" && view.platform !== "manual" ? (
      <Suspense fallback={<CategoryFallback categoryId={view.categoryId} />}>
        <CategoryPicker siteId={siteId} categoryId={view.categoryId} platform={view.platform} />
      </Suspense>
    ) : undefined;
  const copy = articlePageCopy(view.platform);
  const flash = { ...FLASH, ...platformFlash(copy) };
  const q = typeof query.q === "string" && Object.hasOwn(flash, query.q) && stillPending(query.q, view) ? flash[query.q] : null;
  const badge = ARTICLE_STATUS_BADGE[view.status];

  return (
    <div className="space-y-5">
      <Link href={`/sites/${siteId}/articles`} className={`${TEXT_LINK} inline-flex items-center gap-1.5 text-sm`}>
        <ArrowLeft aria-hidden className="size-4" />
        Articles
      </Link>

      {q ? (
        <Notice role={q.error ? "alert" : "status"} tone={q.error ? "danger" : "success"}>
          {q.text}
        </Notice>
      ) : null}

      {view.status === "interviewing" ? (
        <ArticleChat
          siteId={siteId}
          articleId={view.id}
          topic={view.topic}
          messages={view.messages}
          readyToWrite={view.readyToWrite}
          needsReply={view.needsReply}
          voicePending={await voicePending(siteId, view)}
        />
      ) : (
        <>
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0 space-y-1.5">
              <h3 className="text-lg font-semibold break-words text-fog-100">{view.topic.title}</h3>
              <IntentBadge intent={view.topic.intent} />
            </div>
            <Badge tone={badge.tone} dot>
              {badge.label}
            </Badge>
          </div>

          {view.progress ? <ArticleProgress steps={view.progress} queued={view.status === "queued"} /> : null}
          {/* A queued article whose writing never started can be rejected; refused while a run is under way. */}
          {view.status === "queued" ? <QueuedReject siteId={siteId} articleId={view.id} /> : null}
          {view.status === "publishing" ? (
            <Notice role="status">
              {copy.publishing}
              <AutoRefresh />
            </Notice>
          ) : null}
          {view.status === "ready" || view.status === "publishing" || view.status === "published" || view.status === "failed" ? (
            <ArticleReview siteId={siteId} view={view} categoryPicker={categoryPicker} />
          ) : null}

          {view.messages.length > 0 ? (
            <Panel title="Your interview" level={3}>
              <ChatTranscript messages={view.messages} />
            </Panel>
          ) : null}
        </>
      )}
    </div>
  );
}
