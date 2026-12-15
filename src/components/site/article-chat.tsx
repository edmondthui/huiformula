"use client";

import { cn } from "cn";
import { ArrowUp } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import { useFormStatus } from "react-dom";
import { Notice, PANEL } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import { AutoRefresh } from "@/components/site/auto-refresh";
import { IntentBadge } from "@/components/site/intent-badge";
import { Spinner } from "@/components/site/run-now-button";
import { discard, writeNow } from "@/app/(app)/sites/[siteId]/articles/[articleId]/actions";
import { DISCARD_CONFIRM, INTERVIEW_FAILED_COPY, INTERVIEW_NOT_SENT_COPY, INTERVIEW_REFUSAL_COPY, VOICE_WAIT_COPY } from "@/lib/articles/copy";
import { OWNER_MESSAGE_MAX } from "@/lib/articles/types";
import type { ArticleMessage } from "@/lib/dashboard/article";
import type { Intent } from "@/lib/topics/types";

export interface ArticleChatProps {
  siteId: string;
  articleId: string;
  topic: { title: string; intent: Intent };
  messages: ArticleMessage[];
  readyToWrite: boolean;
  /** The owner's last message has no reply and none is streaming. */
  needsReply: boolean;
  /** The site's voice is being learned: wait (refreshing) before the opening question. */
  voicePending: boolean;
}

/** Waiting for the voice never blocks the interview longer than this; it then starts without one. */
const VOICE_WAIT_MAX_MS = 3 * 60 * 1000;
/** After a reply streamed, the page refreshes until the stored transcript has caught up, this many times at most. */
const CATCH_UP_TRIES = 5;
const CATCH_UP_MS = 1500;

/** One request in flight or just finished: what to show until the stored transcript has it. */
interface Turn {
  /** How many stored messages there were when it was sent. */
  base: number;
  /** The owner's text; null for the opening question or a retry. */
  owner: string | null;
  text: string;
  streaming: boolean;
}

/** The read-only transcript: the interviewer on the left as plain text, the owner on the right in a bubble. */
export function ChatTranscript({ messages, children }: { messages: ArticleMessage[]; children?: React.ReactNode }) {
  return (
    <ol role="log" aria-label="Interview" aria-live="polite" className="space-y-5">
      {messages.map((m) => (
        <ChatBubble key={m.id} role={m.role}>
          {m.content}
        </ChatBubble>
      ))}
      {children}
    </ol>
  );
}

function ChatBubble({ role, children, testId }: { role: "assistant" | "owner"; children: React.ReactNode; testId?: string }) {
  return role === "owner" ? (
    <li className="flex justify-end">
      <p className="max-w-[85%] whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-ink-800 px-4 py-2.5 text-[15px] leading-relaxed text-fog-100">{children}</p>
    </li>
  ) : (
    <li className="max-w-[92%]">
      <p data-testid={testId} className="whitespace-pre-wrap break-words text-[15px] leading-relaxed text-fog-200">
        {children}
      </p>
    </li>
  );
}

function WriteItNow({ siteId, articleId, disabled, variant = "default" }: { siteId: string; articleId: string; disabled: boolean; variant?: "default" | "outline" }) {
  return (
    <form action={writeNow.bind(null, siteId, articleId)}>
      <WriteItNowButton disabled={disabled} variant={variant} />
    </form>
  );
}

function WriteItNowButton({ disabled, variant }: { disabled: boolean; variant: "default" | "outline" }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant={variant} disabled={disabled || pending} aria-busy={pending}>
      {pending ? <Spinner /> : null}
      Write it now
    </Button>
  );
}

function DiscardButton({ siteId, articleId, disabled }: { siteId: string; articleId: string; disabled: boolean }) {
  return (
    <form
      action={discard.bind(null, siteId, articleId)}
      onSubmit={(e) => {
        if (!window.confirm(DISCARD_CONFIRM)) e.preventDefault();
      }}
    >
      <Button type="submit" size="sm" variant="ghost" disabled={disabled}>
        Discard
      </Button>
    </form>
  );
}

/**
 * The interview, like a chat app: the transcript, a composer at the bottom, Write it now in the
 * header. Each answer is POSTed to the chat route and the reply streams into the last bubble; the
 * page refreshes when it ends. On an empty transcript it asks for the opening question once (after
 * the site's voice is learned). A reply that failed shows Try again, which asks again without
 * resending the owner's text; the composer stays disabled until then.
 */
export function ArticleChat({ siteId, articleId, topic, messages, readyToWrite, needsReply, voicePending }: ArticleChatProps) {
  const router = useRouter();
  const [draft, setDraft] = useState("");
  const [turn, setTurn] = useState<Turn | null>(null);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [voiceGaveUp, setVoiceGaveUp] = useState(false);
  const [catchUps, setCatchUps] = useState(0);
  const opened = useRef(false);
  const endRef = useRef<HTMLDivElement>(null);

  const waitingForVoice = voicePending && !voiceGaveUp;
  const streaming = turn?.streaming === true;
  // Stored messages the last request should add: the owner's answer (when it had one) and the reply.
  const expected = turn ? turn.base + (turn.owner === null ? 1 : 2) : 0;
  const showTurn = turn !== null && messages.length < expected;
  const showRetry = !streaming && (needsReply || failed);

  const send = useCallback(
    async (message: string | null) => {
      setNotice(null);
      setFailed(false);
      setCatchUps(0);
      setTurn({ base: messages.length, owner: message, text: "", streaming: true });
      if (message !== null) setDraft("");
      const giveBack = () => {
        if (message !== null) setDraft((d) => (d === "" ? message : d));
      };

      let res: Response;
      try {
        res = await fetch(`/api/articles/${articleId}/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ message }),
        });
      } catch {
        setTurn(null);
        giveBack();
        setNotice(INTERVIEW_NOT_SENT_COPY);
        if (message === null) setFailed(true);
        return;
      }

      if (!res.ok || !res.body) {
        const code = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
        setTurn(null);
        // Refused before anything was saved: the text goes back in the composer.
        giveBack();
        if (code === "not_interviewing") {
          router.refresh();
          return;
        }
        if (code === "busy") router.refresh();
        if (code !== "reply_pending") setNotice(typeof code === "string" && Object.hasOwn(INTERVIEW_REFUSAL_COPY, code) ? INTERVIEW_REFUSAL_COPY[code] : INTERVIEW_FAILED_COPY);
        // A reply still owed (or a refused opening question): Try again asks for it.
        if (code === "reply_pending" || message === null) setFailed(true);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let broke = false;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
          const now = text;
          setTurn((t) => (t ? { ...t, text: now } : t));
        }
        text += decoder.decode();
      } catch {
        broke = true;
      }
      if (broke) {
        // The answer (if any) was saved; the reply wasn't. Try again asks for it without resending.
        setTurn(null);
        setFailed(true);
      } else if (text.trim() === "") {
        // Ended normally with no text (a reply that was only the ready-to-write call): the refreshed
        // page says what happened (the ready banner, or Try again when the server owes a reply).
        setTurn(null);
      } else {
        setTurn((t) => (t ? { ...t, text, streaming: false } : t));
      }
      router.refresh();
    },
    [articleId, messages.length, router],
  );

  // The opening question, once, when the transcript is empty and the voice is ready (or given up on).
  useEffect(() => {
    if (waitingForVoice || messages.length > 0 || opened.current) return;
    opened.current = true;
    void send(null);
  }, [waitingForVoice, messages.length, send]);

  // Never wait for the voice forever: after a few minutes the interview starts without it.
  useEffect(() => {
    if (!voicePending) return;
    const id = setTimeout(() => setVoiceGaveUp(true), VOICE_WAIT_MAX_MS);
    return () => clearTimeout(id);
  }, [voicePending]);

  // The reply finished streaming before the server stored it: refresh until it shows, a few times.
  useEffect(() => {
    if (!turn || turn.streaming || messages.length >= expected) return;
    if (catchUps >= CATCH_UP_TRIES) return;
    const id = setTimeout(() => {
      setCatchUps((n) => n + 1);
      router.refresh();
    }, CATCH_UP_MS);
    return () => clearTimeout(id);
  }, [turn, messages.length, expected, catchUps, router]);

  // Keep the newest message in view.
  const streamedText = turn?.text ?? "";
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [messages.length, streamedText]);

  // The interviewer has enough and owes no reply to the last answer: the next step is Write it now.
  const awaitingWrite = readyToWrite && messages.at(-1)?.role === "owner";
  const canType = !streaming && !showRetry && !waitingForVoice && !awaitingWrite && messages.length > 0;
  const submit = () => {
    const text = draft.trim();
    if (!canType || text === "") return;
    void send(text);
  };

  return (
    <section aria-labelledby="interview-title" className={cn(PANEL, "flex flex-col")}>
      <header className="flex flex-col gap-3 border-b border-ink-700/80 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 space-y-1.5">
          <p className="text-xs font-medium uppercase tracking-wide text-fog-500">Interview</p>
          <h3 id="interview-title" className="text-[15px] font-semibold break-words text-fog-100">
            {topic.title}
          </h3>
          <IntentBadge intent={topic.intent} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <DiscardButton siteId={siteId} articleId={articleId} disabled={streaming} />
          <WriteItNow siteId={siteId} articleId={articleId} disabled={streaming} />
        </div>
      </header>

      <div className="max-h-[60vh] min-h-64 overflow-y-auto px-5 py-5">
        {waitingForVoice && messages.length === 0 ? (
          <div role="status" className="flex items-center gap-3 text-sm text-fog-300">
            <span className="text-accent-400">
              <Spinner />
            </span>
            {VOICE_WAIT_COPY}
            <AutoRefresh seconds={3} />
          </div>
        ) : null}
        <ChatTranscript messages={messages}>
          {showTurn && turn.owner !== null && messages.length === turn.base ? <ChatBubble role="owner">{turn.owner}</ChatBubble> : null}
          {showTurn ? (
            turn.text === "" ? (
              <li className="flex items-center gap-2 text-sm text-fog-500">
                <Spinner />
                <span>HUI is thinking…</span>
              </li>
            ) : (
              <ChatBubble role="assistant" testId="streaming-reply">
                {turn.text}
              </ChatBubble>
            )
          ) : null}
        </ChatTranscript>
        <div ref={endRef} />
      </div>

      <div className="space-y-3 border-t border-ink-700/80 px-5 py-4">
        {readyToWrite ? (
          <Notice tone="success" title="I have what I need. Write the article?" action={<WriteItNow siteId={siteId} articleId={articleId} disabled={streaming} />} />
        ) : null}
        {showRetry ? (
          <Notice
            role="alert"
            tone="warning"
            action={
              <Button type="button" size="sm" variant="outline" onClick={() => void send(null)}>
                Try again
              </Button>
            }
          >
            {notice ?? INTERVIEW_FAILED_COPY}
          </Notice>
        ) : notice ? (
          <Notice role="alert" tone="danger">
            {notice}
          </Notice>
        ) : null}
        <form
          className="flex items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label htmlFor="interview-answer" className="sr-only">
            Your answer
          </label>
          <textarea
            id="interview-answer"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            disabled={!canType}
            maxLength={OWNER_MESSAGE_MAX}
            rows={2}
            placeholder="Type your answer"
            className="min-h-11 flex-1 resize-y rounded-xl border border-ink-600 bg-ink-950 px-3 py-2.5 text-[15px] text-fog-100 outline-none transition-[border-color] duration-150 placeholder:text-fog-600 hover:border-ink-500 focus-visible:border-accent-500/60 disabled:cursor-not-allowed disabled:opacity-60"
          />
          <Button type="submit" size="icon-lg" aria-label="Send" disabled={!canType || draft.trim() === ""}>
            <ArrowUp aria-hidden />
          </Button>
        </form>
      </div>
    </section>
  );
}
