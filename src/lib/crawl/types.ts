export interface JsonLdBlock {
  raw: string;
  parsed: unknown | null;
  error: string | null;
}

export interface PageSnapshot {
  url: string;
  status: number;
  redirectChain: string[];
  contentType: string | null;
  title: string | null;
  metaDescription: string | null;
  canonical: string | null;
  robotsMeta: string | null;
  xRobotsTag: string | null;
  h1: string[];
  h2: string[];
  h3: string[];
  wordCount: number;
  /** Normalized body text (same exclusions as wordCount), first 1,500 words, at most 10,000 characters. */
  textSample: string;
  internalLinks: string[];
  externalLinks: string[];
  images: { src: string; alt: string | null }[];
  jsonLd: JsonLdBlock[];
  hreflang: { lang: string; href: string }[];
  lang: string | null;
  contentHash: string;
  isHttps: boolean;
  mixedContent: string[];
  truncated: boolean;
}

export interface ExtractInput {
  url: string;
  status: number;
  redirectChain: string[];
  contentType: string | null;
  xRobotsTag: string | null;
  html: string;
  truncated: boolean;
}
