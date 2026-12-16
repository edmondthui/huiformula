import type { ChangeTarget, ChangeType } from "@/lib/queue/types";

/**
 * `ok: true, value: null` means "read fine, nothing set" (no meta description, no HUI block,
 * no robots.txt). A value that could not be read is `ok: false`, never an empty string.
 */
export type ReadResult =
  | { ok: true; value: string | null }
  | { ok: false; reason: string; transient: boolean };

/** A write that went through. `note` is set when the owner should know something about it. */
export interface WriteResult {
  note: string | null;
}

/** robots.txt as HUI stores it and as the site serves it now (WordPress connector). */
export interface RobotsInfo {
  /** HUI's stored text; null while WordPress (and any SEO plugin) builds robots.txt. */
  stored: string | null;
  /** What `/robots.txt` returns now; null when it isn't a 200. */
  served: string | null;
  physical: boolean;
  /** WordPress's "Discourage search engines" is on: stored text isn't served. */
  discouraged: boolean;
  /** `Sitemap: <url>` lines from what is served (else from the stored text). */
  sitemaps: string[];
}

export interface Connector {
  platform: "wordpress" | "shopify" | "manual";
  supports(type: ChangeType, target?: ChangeTarget): boolean;
  resolve(url: string): Promise<ChangeTarget>;
  read(type: ChangeType, target: ChangeTarget): Promise<ReadResult>;
  /** `value: null` clears the field (back to "nothing set"), which is how an undo restores a null. */
  write?(type: ChangeType, target: ChangeTarget, value: string | null): Promise<WriteResult | void>;
  /**
   * HUI's stored text replaces everything WordPress and SEO plugins put in robots.txt, so a
   * robots.txt proposal must carry the site's Sitemap lines over; this is where to get them.
   */
  robotsTxt?(): Promise<RobotsInfo>;
  /**
   * The site's category names, and which one is WordPress's default ("Uncategorized" unless
   * renamed); `defaultName` is null when WordPress didn't say. AI term proposals use only these.
   */
  categories?(): Promise<{ names: string[]; defaultName: string | null }>;
  /** The site's categories with their ids (Shopify: its blogs), for the article Edit form's picker. */
  categoryOptions?(): Promise<{ id: number; name: string }[]>;
  /**
   * Creates a post as the connected user; `categoryId: null` leaves it in the site's default
   * category. Shopify: a blog article in that blog (null = the store's first blog), hidden unless
   * `status` is `publish`.
   */
  createPost?(input: NewPost): Promise<{ id: number; link: string; status?: string }>;
  /**
   * Posts (any status but trash) with this slug: how a publish finds a post an earlier attempt
   * created, so it never creates a second one. `dateGmt` is null when WordPress didn't give one.
   * Shopify: articles with exactly this handle, `dateGmt` from their `createdAt`.
   */
  findPostBySlug?(slug: string): Promise<{ id: number; link: string; title: string; dateGmt: Date | null }[]>;
  /**
   * A post's WordPress status (`publish`, `draft`, `private`, `trash`, …); null when it no longer
   * exists. Shopify: `publish` (visible) or `draft` (hidden).
   */
  postStatus?(id: number): Promise<string | null>;
  /**
   * Moves a post to the site's trash (recoverable there); `"gone"` when it was already deleted or
   * trashed. Shopify has no trash: the article is hidden and its handle moved aside, never deleted.
   */
  trashPost?(id: number): Promise<"trashed" | "gone">;
}

/** A new post from an approved article. `html` is already sanitized; `excerpt` is the meta description. */
export interface NewPost {
  title: string;
  html: string;
  slug: string;
  excerpt: string;
  status: "draft" | "publish";
  categoryId: number | null;
}

export class ConnectorError extends Error {
  readonly transient: boolean;
  readonly authFailed: boolean;
  /**
   * Set when a failed write left a known value on the site (possibly not the one from before
   * the write); undefined when nothing is known.
   */
  readonly liveValue: string | null | undefined;

  constructor(
    message: string,
    opts: { transient?: boolean; authFailed?: boolean; liveValue?: string | null } = {},
  ) {
    super(message);
    this.name = "ConnectorError";
    this.transient = opts.transient ?? false;
    this.authFailed = opts.authFailed ?? false;
    this.liveValue = opts.liveValue;
  }
}
