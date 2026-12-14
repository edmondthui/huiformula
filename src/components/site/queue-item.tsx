"use client";

import { useState, useTransition } from "react";
import { useFormStatus } from "react-dom";
import { Button } from "@/components/ui/button";
import { approve, markItemDone, refresh, reject, undo } from "@/app/sites/[siteId]/queue/actions";
import { CANT_CHECK, MARKED_DONE_BY_YOU, STALE_COPY } from "@/lib/queue/copy";
import type { DiffLine, QueueItemView, Shown } from "@/lib/dashboard/queue";

export interface ItemFilters {
  type?: string;
  status?: string;
}

const BOX = "rounded-lg border bg-background px-3 py-2 text-sm";

function Value({ value }: { value: Shown }) {
  switch (value.kind) {
    case "unreadable":
      return <p className="text-muted-foreground italic">Could not read</p>;
    case "none":
      return <p className="text-muted-foreground italic">Not set</p>;
    case "text":
      return <p className="break-words whitespace-pre-wrap">{value.text}</p>;
    case "html":
      // Already reduced to p, h2, h3, ul, ol, li, strong, em, a[href] by sanitizeSectionHtml on the server.
      return <div className="queue-html space-y-2 break-words [&_a]:underline [&_h2]:font-semibold [&_h3]:font-semibold [&_ol]:list-decimal [&_ol]:pl-5 [&_ul]:list-disc [&_ul]:pl-5" dangerouslySetInnerHTML={{ __html: value.html }} />;
  }
}

const DIFF_MARK: Record<DiffLine["op"], string> = { same: " ", add: "+", remove: "-" };
const DIFF_CLASS: Record<DiffLine["op"], string> = {
  same: "text-muted-foreground",
  add: "bg-emerald-500/10 text-emerald-300",
  remove: "bg-destructive/10 text-destructive",
};

function Diff({ lines }: { lines: DiffLine[] }) {
  return (
    <pre aria-label="Changes, line by line" className="max-h-96 overflow-auto rounded-lg border bg-background py-2 font-mono text-xs">
      {lines.map((l, i) => (
        <span key={i} className={`block px-3 whitespace-pre-wrap ${DIFF_CLASS[l.op]}`}>
          <span aria-hidden="true">{DIFF_MARK[l.op]} </span>
          <span className="sr-only">{l.op === "add" ? "Added: " : l.op === "remove" ? "Removed: " : ""}</span>
          {l.text}
        </span>
      ))}
    </pre>
  );
}

function Values({ item }: { item: QueueItemView }) {
  if (item.slugChange) {
    return (
      <p className="text-sm break-all">
        <span className="text-muted-foreground">{item.slugChange.from}</span> <span aria-label="becomes">→</span> <span className="font-medium">{item.slugChange.to}</span>
      </p>
    );
  }
  if (item.diff) return <Diff lines={item.diff} />;
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">Current</p>
        <div className={BOX}>
          <Value value={item.current} />
        </div>
      </div>
      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">Proposed</p>
        <div className={BOX}>
          <Value value={item.proposed} />
        </div>
      </div>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={() => {
          if (!navigator.clipboard) return setCopied(false);
          void navigator.clipboard.writeText(text).then(() => setCopied(true), () => setCopied(false));
        }}
      >
        Copy
      </Button>
      <span aria-live="polite" className="text-xs text-muted-foreground">
        {copied === true ? "Copied" : copied === false ? "Couldn't copy. Select the text and copy it yourself." : ""}
      </span>
    </>
  );
}

function EditForm({ siteId, item, filters, onCancel }: { siteId: string; item: QueueItemView; filters: ItemFilters; onCancel: () => void }) {
  const [value, setValue] = useState(item.rawProposed);
  const [pending, startTransition] = useTransition();
  const over = item.editLimit !== null && value.length > item.editLimit;
  const id = `edit-${item.id}`;
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(() => approve(siteId, item.id, item.seen, value, filters));
      }}
    >
      <label htmlFor={id} className="text-xs font-medium text-muted-foreground">
        Your version
      </label>
      <textarea
        id={id}
        className="block min-h-24 w-full rounded-md border bg-background px-3 py-2 text-sm"
        value={value}
        onChange={(e) => setValue(e.target.value)}
      />
      <p className="text-xs text-muted-foreground">
        {value.length} characters.{item.editHint ? ` ${item.editHint}` : ""}
        {over ? ` This is longer than the ${item.editLimit} characters this field takes, so HUI won't save it.` : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? "Approving" : "Approve this version"}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

function SubmitButton({ children, variant }: { children: string; variant: "default" | "outline" | "destructive" }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="sm" variant={variant} disabled={pending}>
      {children}
    </Button>
  );
}

function ActionButton({ action, children, variant = "outline" }: { action: () => Promise<void>; children: string; variant?: "default" | "outline" | "destructive" }) {
  return (
    <form action={action}>
      <SubmitButton variant={variant}>{children}</SubmitButton>
    </form>
  );
}

export function QueueItem({ siteId, item, filters }: { siteId: string; item: QueueItemView; filters: ItemFilters }) {
  const [editing, setEditing] = useState(false);
  const { status, mode } = item;
  const manual = mode === "manual";
  const showManual = manual && (status === "pending" || (status === "approved" && !item.markedDone));

  return (
    <li className="space-y-3 rounded-xl border bg-card px-5 py-4">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-medium">{item.typeLabel}</span>
        <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">{item.statusLabel}</span>
        {item.auto ? <span className="rounded-full border px-2 py-0.5 text-xs text-muted-foreground">Automatic</span> : null}
        {manual ? <span className="text-xs text-muted-foreground">You make this change</span> : null}
      </div>
      <p className="text-sm break-all text-muted-foreground">{item.pageUrl ?? "Whole site"}</p>
      <p className="text-sm">{item.reason}</p>

      <Values item={item} />
      {item.note ? <p className="text-sm text-muted-foreground">{item.note}</p> : null}

      {item.error ? (
        status === "failed" ? (
          <p role="alert" className="text-sm text-destructive">
            {item.error}
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">{item.error}</p>
        )
      ) : null}

      {status === "stale" ? <p className="text-sm text-muted-foreground">{STALE_COPY}</p> : null}

      {showManual ? <p className="text-sm">{item.manualStep}</p> : null}

      {status === "approved" && mode === "wordpress" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Applying…
        </p>
      ) : null}
      {item.selfReported ? (
        <p className="text-sm text-muted-foreground">
          {MARKED_DONE_BY_YOU} {CANT_CHECK}
        </p>
      ) : null}
      {status === "approved" && manual && item.markedDone ? (
        <p className="text-sm text-muted-foreground">Marked as done. {item.doneNote}</p>
      ) : null}

      {editing ? (
        <EditForm siteId={siteId} item={item} filters={filters} onCancel={() => setEditing(false)} />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          {status === "pending" ? (
            <>
              <ActionButton action={approve.bind(null, siteId, item.id, item.seen, undefined, filters)} variant="default">
                Approve
              </ActionButton>
              {item.editable ? (
                <Button type="button" size="sm" variant="outline" onClick={() => setEditing(true)}>
                  Edit then approve
                </Button>
              ) : null}
            </>
          ) : null}
          {showManual ? (
            <>
              <CopyButton text={item.copyText} />
              <ActionButton action={markItemDone.bind(null, siteId, item.id, filters)}>Mark as done</ActionButton>
            </>
          ) : null}
          {status === "stale" || status === "failed" ? (
            <ActionButton action={refresh.bind(null, siteId, item.id, filters)}>Refresh</ActionButton>
          ) : null}
          {status === "applied" && item.canUndo ? <ActionButton action={undo.bind(null, siteId, item.id, filters)}>Undo</ActionButton> : null}
          {status === "pending" || status === "stale" || status === "failed" || (status === "approved" && manual && !item.markedDone) ? (
            <ActionButton action={reject.bind(null, siteId, item.id, filters)} variant="destructive">
              Reject
            </ActionButton>
          ) : null}
        </div>
      )}
      {showManual ? <p className="text-xs text-muted-foreground">{item.doneNote}</p> : null}
    </li>
  );
}
