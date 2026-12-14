export const CHANGE_TYPES = [
  "seo_title",
  "meta_description",
  "image_alt",
  "broken_link_fix",
  "canonical",
  "content_edit",
] as const;
export type ChangeType = (typeof CHANGE_TYPES)[number];

export const CHANGE_STATUSES = [
  "pending",
  "approved",
  "rejected",
  "applied",
  "failed",
  "stale",
  "rolled_back",
] as const;
export type ChangeStatus = (typeof CHANGE_STATUSES)[number];

export interface ChangeTarget {
  url: string;
  objectType: "post" | "page" | null;
  objectId: number | null;
  imageSrc?: string;
  linkHref?: string;
  sectionHeading?: string;
}

/** Stable identity of what a change touches; used to dedupe pending proposals. */
export function targetKey(t: ChangeTarget): string {
  let key = `${t.objectType ?? "url"}:${t.objectId ?? t.url}`;
  if (t.imageSrc) key += `|img:${t.imageSrc}`;
  if (t.linkHref) key += `|link:${t.linkHref}`;
  if (t.sectionHeading) key += `|sec:${t.sectionHeading}`;
  return key;
}
