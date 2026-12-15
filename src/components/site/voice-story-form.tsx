"use client";

import { useActionState, useState } from "react";
import { useFormStatus } from "react-dom";
import { rebuildVoice, saveVoiceStory, type VoiceStoryState } from "@/app/(app)/sites/[siteId]/settings/actions";
import { INPUT, Notice } from "@/components/app/ui";
import { Button } from "@/components/ui/button";
import { STORY_CAP, VOICE_CAP } from "@/lib/articles/types";

export const FULL_COPY = "One of these files is full, so HUI skipped what it learned from your latest interviews. Trim the file to make room.";
export const STALE_COPY =
  "HUI changed these files while you were editing, so nothing was saved. The boxes below now hold the current text. Your own text is kept here: copy what you want, then edit and save again.";

const fmt = (n: number) => n.toLocaleString("en-US");
const AREA = `${INPUT} h-auto min-h-48 w-full py-2 font-mono text-[13px] leading-relaxed`;

function Counter({ id, length, cap }: { id: string; length: number; cap: number }) {
  return (
    <p id={id} className={`text-xs tabular-nums ${length > cap ? "text-red-300" : "text-fog-400"}`}>
      {fmt(length)} / {fmt(cap)}
    </p>
  );
}

/** Submit button of the rebuild form: disabled while the action is pending (one click, one rebuild). */
function RebuildButton({ blocked, building }: { blocked: boolean; building: boolean }) {
  const { pending } = useFormStatus();
  return (
    <Button type="submit" size="nav" variant="outline" disabled={pending || blocked || building}>
      {pending || building ? "Reading your site…" : "Rebuild from my site"}
    </Button>
  );
}

/**
 * Settings → Voice and story: how the business writes, and what only it knows. The save is versioned:
 * when HUI changed the files since the page loaded, the owner's typed text goes into a notice they can
 * copy and the boxes show the current saved text with a fresh version, so one more save works.
 */
export function VoiceStoryForm({
  siteId,
  voice,
  story,
  updatedAt,
  full,
  canRebuild,
  rebuildBlocked,
  voiceBuilding,
}: {
  siteId: string;
  voice: string;
  story: string;
  /** ISO time of the files' current version. */
  updatedAt: string;
  full: boolean;
  /** Never edited by the owner: offer Rebuild from my site. */
  canRebuild: boolean;
  /** Why a rebuild can't start now (paused site, run in progress), or null. */
  rebuildBlocked: string | null;
  voiceBuilding: boolean;
}) {
  const [state, action, pending] = useActionState(saveVoiceStory.bind(null, siteId), null as VoiceStoryState | null);
  const [voiceText, setVoiceText] = useState(voice);
  const [storyText, setStoryText] = useState(story);
  const [version, setVersion] = useState(updatedAt);
  const [typed, setTyped] = useState<{ voice: string; story: string } | null>(null);
  const [seen, setSeen] = useState<VoiceStoryState | null>(null);
  const [lastProps, setLastProps] = useState({ voice, story, updatedAt });

  // Adopt a new result once (state-from-props pattern: no effect, no extra render pass).
  if (state !== seen) {
    setSeen(state);
    if (state?.status === "stale") {
      setTyped({ voice: voiceText, story: storyText });
      setVoiceText(state.voice);
      setStoryText(state.story);
      setVersion(state.updatedAt);
    } else if (state?.status === "saved") {
      setTyped(null);
      setVersion(state.updatedAt);
    }
  }
  // The page reloaded with newer files (a rebuild finished): show them, unless the owner is mid-edit.
  if (lastProps.updatedAt !== updatedAt) {
    setLastProps({ voice, story, updatedAt });
    if (voiceText === lastProps.voice && storyText === lastProps.story) {
      setVoiceText(voice);
      setStoryText(story);
      setVersion(updatedAt);
    }
  }

  return (
    <div className="space-y-4">
      {full ? <Notice tone="warning" role="status">{FULL_COPY}</Notice> : null}
      {state?.status === "stale" && typed ? (
        <Notice tone="warning" role="alert" title="Not saved: the files changed">
          <p>{STALE_COPY}</p>
          <div className="mt-3 space-y-3">
            <label className="block space-y-1 text-xs text-fog-300">
              Your voice text
              <textarea readOnly aria-label="Your voice text" value={typed.voice} className={`${AREA} min-h-24`} onFocus={(e) => e.currentTarget.select()} />
            </label>
            <label className="block space-y-1 text-xs text-fog-300">
              Your story text
              <textarea readOnly aria-label="Your story text" value={typed.story} className={`${AREA} min-h-24`} onFocus={(e) => e.currentTarget.select()} />
            </label>
          </div>
        </Notice>
      ) : null}
      {state?.status === "saved" ? <Notice tone="success" role="status">Voice and story saved.</Notice> : null}
      {state?.status === "too_long" ? (
        <Notice tone="danger" role="alert">One of the files is over its limit, so nothing was saved. Shorten it and save again.</Notice>
      ) : null}
      <form action={action} className="space-y-4">
        <input type="hidden" name="expectedUpdatedAt" value={version} />
        <div className="space-y-1.5">
          <label htmlFor="voice-file" className="block text-sm font-medium text-fog-100">Voice</label>
          <p className="text-[13px] text-fog-400">How your business writes and talks: tone, phrases you use, words to avoid.</p>
          <textarea id="voice-file" name="voice" value={voiceText} onChange={(e) => setVoiceText(e.target.value)} aria-describedby="voice-count" className={AREA} />
          <Counter id="voice-count" length={voiceText.length} cap={VOICE_CAP} />
        </div>
        <div className="space-y-1.5">
          <label htmlFor="story-file" className="block text-sm font-medium text-fog-100">Story</label>
          <p className="text-[13px] text-fog-400">What only you know: how you work, customer stories, numbers, opinions, things you never say.</p>
          <textarea id="story-file" name="story" value={storyText} onChange={(e) => setStoryText(e.target.value)} aria-describedby="story-count" className={`${AREA} min-h-72`} />
          <Counter id="story-count" length={storyText.length} cap={STORY_CAP} />
        </div>
        <Button type="submit" size="nav" disabled={pending || voiceText.length > VOICE_CAP || storyText.length > STORY_CAP}>
          {pending ? "Saving" : "Save voice and story"}
        </Button>
      </form>
      {canRebuild ? (
        <form action={rebuildVoice.bind(null, siteId)} className="space-y-1.5 border-t border-ink-700/80 pt-4">
          <RebuildButton blocked={rebuildBlocked !== null} building={voiceBuilding} />
          <p className="text-[13px] text-fog-400">
            {rebuildBlocked ?? "Learns your voice from your site again and replaces the voice above. It uses your AI key. Offered only until you edit the voice yourself."}
          </p>
        </form>
      ) : null}
    </div>
  );
}
