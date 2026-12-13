# HUI design system

The visual system and page format for huiformula.com. It is modelled closely on the layout and CSS of
kellosolutions.com (studied 2026-12-13): a near-black "ink" canvas, pale "fog" text, a single lime
accent with a teal partner, frosted-glass surfaces with 1px gradient hairlines, and fully rounded
(pill) controls. Only the system is borrowed. HUI keeps its own name, copy, proof and imagery.

Source of truth in code: `src/app/globals.css` (tokens + utilities) and `src/components/ui/`.

---

## 1. Foundations

### Color

The palette is three ramps plus two glows. Everything is dark mode; `color-scheme: dark`.

| Token | Hex | Use |
|---|---|---|
| `ink-950` | `#04070a` | Page background, text on accent fills |
| `ink-900` | `#070b10` | Raised panels, `glass-strong` base, image wells |
| `ink-850` | `#0a0f15` | Gradient stop inside mock screens |
| `ink-800` | `#0e141c` | Tag/chip fill (`/60`), inputs |
| `ink-700` | `#151d26` | Section rules (`/50`, `/60`), timeline rail |
| `ink-600` | `#1d2733` | Default border (at 70%), outline buttons, chips |
| `ink-500` | `#2a3644` | Hover border, scrollbar hover |
| `fog-100` | `#f2f7f4` | Headings, strong text, primary text in cards |
| `fog-200` | `#d7e0da` | Body text (the `body` color) |
| `fog-300` | `#a9b5ad` | Lead paragraphs, list items, links in footer |
| `fog-400` | `#7d8a83` | Supporting paragraphs, muted half of a heading |
| `fog-500` | `#5b6660` | Captions, footer column labels, meta |
| `fog-600` | ~`#46504a` | Placeholders, fine print |
| `accent-200` | `#cbfdab` | Hover text on accent-tinted controls |
| `accent-300` | `#b5fc87` | Gradient start, accent-tinted text |
| `accent-400` | `#a9fc73` | Icon color, prices, hover fill of the CTA |
| `accent-500` | `#9bfd5c` | **The** accent: CTA fill, dots, focus ring |
| `accent-600` | `#79e633` | Gradient end on solid accent panels |
| `cyan-glow` | `#2dd4bf` | Gradient partner to the accent (text, rails, glows) |
| sky glow | `rgb(56 189 248)` | Background glow only, at 10% |

Rules:

- Default border: `color-mix(in oklab, ink-600 70%, transparent)` on `*`.
- Text selection: accent-500 at 35% background, fog-100 text.
- Accent appears as a **fill** only on the primary call to action and small active dots. Elsewhere it
  is a tint: `accent-500/10` fill + `accent-500/20–30` border + `accent-300/400` text.
- Status colors (reports) are the Tailwind amber/emerald/rose/sky 300–500 shades used as tints on
  ink, for example `bg-amber-400/10 text-amber-300 border-amber-400/25`. Never light pastel fills.

### Typography

- Sans: **Inter** (variable 100–900), via `next/font`, fallback metrics-adjusted Arial.
- Mono: **JetBrains Mono** (100–800), for step numbers and technical eyebrows.
- `h1–h4`: color fog-100, `letter-spacing: -0.03em`, `text-wrap: balance`. `p`: `text-wrap: pretty`.
- Body: fog-200, `-webkit-font-smoothing: antialiased`, `text-rendering: optimizeLegibility`.

| Role | Classes |
|---|---|
| Hero h1 | `text-[2.8rem] sm:text-6xl lg:text-[4rem] xl:text-[4.5rem] font-bold leading-[1.03] tracking-[-0.04em] max-w-2xl` |
| Hero lead | `text-lg sm:text-xl font-medium leading-relaxed text-fog-300 max-w-xl`, with one closing sentence in `font-semibold text-fog-100` |
| Section h2 | `text-3xl sm:text-4xl lg:text-[2.75rem] font-semibold leading-[1.12]` |
| Split h2 | First clause fog-100, second clause `<span class="text-fog-400">` |
| CTA h2 | `text-3xl sm:text-5xl font-semibold leading-tight` |
| Section intro | `text-base sm:text-lg leading-relaxed text-fog-400` |
| Card h3 | `text-lg font-semibold text-fog-100` (grid cells: `text-base`; timeline: `text-xl`) |
| Card body | `text-sm leading-relaxed text-fog-400` |
| List item | `text-[15px] font-semibold text-fog-200` (hero), `text-[13px] text-fog-300` (cards) |
| Stat value | `text-2xl font-bold text-fog-100 tabular-nums`; label `text-xs text-fog-500` under it |
| Mono eyebrow | `font-mono text-[11px] uppercase tracking-[0.1em] text-accent-500/80` |
| Column label | `text-xs font-semibold uppercase tracking-[0.14em] text-fog-500` |
| Step number | `font-mono text-xs text-accent-500` (`01`, `02`, …) |
| Brand word | `text-[15px] font-semibold tracking-tight text-fog-100` + `<span class="text-accent-500">.</span>` |

Gradient text (key words in the hero only):
`bg-gradient-to-br from-accent-300 via-accent-400 to-cyan-glow bg-clip-text text-transparent`.

### Spacing, width and radius

- Spacing unit `0.25rem`. `--nav-height: 4.5rem`. `scroll-padding-top: calc(var(--nav-height) + 1.5rem)`.
- Container: `mx-auto w-full max-w-7xl px-5 md:px-8`. Wide carousels: `max-w-[88rem]`.
- Section rhythm: `relative py-24 sm:py-32`. Alternate sections can carry `border-y border-ink-700/50`.
- Heading block to content: `mt-14` (grids) / `mt-16` (timeline).
- Radius: pills `rounded-full` for every button, input, chip and tag. Cards `rounded-3xl`
  (1.5rem). The closing CTA panel `rounded-[2rem]`. Icon tiles `rounded-xl` / `rounded-2xl`.

### Scrollbar and focus

- `::-webkit-scrollbar` 10px; track ink-950; thumb ink-600 with a 2px ink-950 border, `999px` radius.
- `:focus-visible { outline: 2px solid accent-500; outline-offset: 3px; border-radius: 4px }`.

---

## 2. Surfaces and utilities

```css
.glass        { background: linear-gradient(160deg, #ffffff0e, #ffffff04 45%, #ffffff01);
                border: 1px solid #ffffff14; backdrop-filter: blur(16px) saturate(140%); }
.glass-strong { background: color-mix(in oklab, var(--color-ink-900) 78%, transparent);
                border: 1px solid #ffffff17; backdrop-filter: blur(22px) saturate(160%); }
.card-hairline { isolation: isolate; position: relative; }
.card-hairline::before { /* 1px gradient border drawn with a masked pseudo-element */
  content: ""; position: absolute; inset: 0; padding: 1px; border-radius: inherit; pointer-events: none;
  background: linear-gradient(140deg, #ffffff24, #ffffff05 40%, #9bfd5c00 60%);
  mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); mask-composite: exclude;
  transition: background .5s; }
.card-hairline:hover::before { background: linear-gradient(140deg, #9bfd5c8c, #ffffff14 45%, #2dd4bf47); }
.grid-lines   { background-image: linear-gradient(90deg, #ffffff09 1px, #0000 0), linear-gradient(#ffffff09 1px, #0000 0);
                background-size: 64px 64px; }
.mask-fade-y  { mask-image: linear-gradient(#0000, #000 12% 88%, #0000); }
.noise        { background-image: url("data:image/svg+xml,…feTurbulence fractalNoise 0.85, 3 octaves…"); }
```

Standard card: `card-hairline glass rounded-3xl` (+ `overflow-hidden` when it holds media).

### Page backdrop (fixed, behind everything, `-z-10`, `aria-hidden`)

1. Solid `ink-950`.
2. `grid-lines mask-fade-y opacity-70`.
3. Accent glow: `-top-[22rem] left-1/2 size-[46rem] -translate-x-1/2 rounded-full blur-[140px]`,
   `radial-gradient(circle, rgba(155,253,92,.20), transparent 70%)`.
4. Teal glow: `-right-40 top-1/3 size-[36rem] blur-[150px]`, teal at 14%.
5. Sky glow: `-left-52 bottom-0 size-[34rem] blur-[150px]`, sky at 10%.
6. `noise opacity-[0.035] mix-blend-overlay`.
7. Vignette: `radial-gradient(ellipse at center, transparent 35%, rgba(4,7,10,.9) 100%)`.

---

## 3. Components

### Buttons (all `rounded-full`, `font-medium`, `transition-colors duration-300`)

| Variant | Classes |
|---|---|
| Primary (`cta`) | `bg-accent-500 text-ink-950 hover:bg-accent-400 shadow-[0_8px_32px_-8px_rgba(155,253,92,0.6)]` + **shine sweep** |
| Glass (`glass`) | `glass text-fog-100 hover:border-accent-500/40 hover:text-white` |
| Outline (small) | `border border-ink-600 text-fog-300 hover:border-accent-500/40 hover:text-accent-400` |
| Accent tint | `border border-accent-500/30 bg-accent-500/[0.07] text-accent-300 hover:text-accent-200` |

Sizes: nav `h-9 px-4 text-sm`; section action `h-11 px-6 text-sm`; hero / CTA `h-13 px-7 text-base`
(hero primary also `font-semibold`); card action `h-10 px-5 text-sm`.

Shine sweep: a blurred white bar (`w-1/2 -skew-x-12 bg-white/25 blur-md`) parked at `-left-full`,
sliding to `left-[150%]` over 700ms on hover. Implemented as `.btn-shine::after`.

Trailing arrow icon (`ArrowRight`, size 16) sits inside the label with `gap-2`.

### Eyebrow pill (above every section heading)

`glass inline-flex items-center gap-2 rounded-full px-3.5 py-1.5 text-xs font-medium tracking-wide text-fog-200`,
led by a **ping dot**: a `size-1.5` accent-500 dot with an `animate-ping` accent-400 halo at 75% opacity.

### Section heading block

```
<div class="flex flex-col gap-5 [items-start | items-center text-center] md:flex-row md:items-end md:justify-between">
  <div class="flex max-w-2xl flex-col gap-5">  eyebrow pill · h2 · intro p  </div>
  [optional glass action button, right-aligned on md+]
</div>
```

Left-aligned for content sections with an action; centered for process, services, testimonials.

### Header

Fixed, `inset-x-0 top-0 z-50 flex justify-center px-4 pt-3 sm:px-6`. Inside, a floating pill nav:
`max-w-7xl rounded-full px-4 py-2.5 sm:px-5 transition-all duration-500`.
At the top of the page it is `border-transparent bg-transparent`; after scrolling it becomes
`glass-strong` with a soft shadow.

- Left: logo mark (`size-8`) + brand word with accent period.
- Center (xl+): links `rounded-full px-4 py-2 text-sm text-fog-400 hover:text-fog-100`. The active
  link is `text-fog-100` over a `border-accent-500/25 bg-accent-500/10` pill. One featured link uses
  the accent-tint style with a leading icon.
- Right: primary CTA `h-9 px-4 text-sm` (hidden below xl) and a mobile **Menu** button
  `h-10 rounded-full border border-ink-500 bg-ink-900/70 px-3 backdrop-blur-md` with a 3-line icon.
- A 2px scroll-progress bar sits above the header: `bg-gradient-to-r from-accent-500 via-accent-300 to-cyan-glow`, `origin-left`, scaled by scroll.

### Tags and chips

- Tech tag: `rounded-full border border-ink-600/80 bg-ink-800/60 px-2.5 py-1 text-[11px] font-medium text-fog-300 hover:border-accent-500/40 hover:text-accent-300`.
- Meta chip (durations): `rounded-full border border-ink-600 px-2.5 py-0.5 text-[11px] text-fog-500`.
- Media label: `glass-strong rounded-full px-3 py-1 text-[11px] font-medium text-fog-200`.
- Floating label on a mock: `glass-strong absolute -top-3 left-1/2 -translate-x-1/2 rounded-full px-3 py-1 text-[10px] font-medium uppercase tracking-[0.14em] text-fog-300`.

### Check list

`flex items-center gap-2.5`, a 16–18px accent-400 `CircleCheck` icon, then the text.

### Inputs

`rounded-full border border-ink-600 bg-ink-950/60 px-4 py-2.5 text-sm text-fog-100 placeholder:text-fog-600 focus:border-accent-500/60 outline-none`.
A combined field + button sits in one `glass rounded-full p-1.5` shell.

---

## 4. Page format (homepage, top to bottom)

1. **Hero** — `min-h-[calc(100svh-var(--nav-height))] flex items-center overflow-hidden`, a conic
   accent/teal glow behind (`size-[54rem] opacity-40 blur-[120px]`). Two columns
   `lg:grid-cols-[1.08fr_0.92fr] gap-12 lg:gap-14`. Left column (`gap-7`): eyebrow pill, h1 with the
   last words in gradient text, lead, 3-item check list, CTA row (primary + glass), and a `dl` of two
   stats over a `border-t border-ink-700/60 pt-8` rule. Right column: a product mock in a glass
   frame with the floating "Example" label, a gradient glow behind it (`inset-6 rounded-[3rem]
   from-accent-500/30 via-cyan-glow/10 blur-3xl`) and a small glass callout card hanging off its
   lower-left edge (`-left-14 bottom-6`, lg+). A "Scroll" cue with a fading 1px line sits at the
   bottom center (lg+).
2. **Showcase cards** (left heading + glass action). Cards: `card-hairline glass rounded-3xl`
   with a `aspect-[16/10]` media well, bottom-up `from-ink-950` overlay, a glass-strong label
   top-left, then a `p-6 gap-4` body: title + accent value on one line, description, check list,
   tags, and a `mt-auto` action row.
3. **Why** — a `gap-px` grid on a `bg-ink-700/40` field inside `rounded-3xl border border-ink-700/60`,
   so the 1px gaps draw the rules. Each cell `bg-ink-950/80 p-8 hover:bg-ink-900/80`, with a
   hover-revealed top hairline (`via-accent-500/60`, scale-x 0→1), a `size-10 rounded-xl border`
   icon tile, h3 and body.
4. **Process** (centered heading) — a vertical timeline. Rail: 1px `bg-ink-700/70` at `left-[27px]`
   (mobile) / center (md+), filled top-down with the accent→teal gradient as you scroll. Each step
   is a `size-14` node (blurred accent halo + `glass-strong size-11` disc with an accent icon) and a
   text block that alternates right-aligned left / left-aligned right on md+: step number + meta
   chip, h3 `text-xl`, body, and a row of small chips.
5. **Services** (centered heading) — `grid gap-5 sm:grid-cols-2 lg:grid-cols-3` of glass cards
   with a cursor-following radial accent glow on hover, an accent-tint icon tile, h3, a mono
   eyebrow, body and tags.
6. **Testimonials** (centered heading) — one `max-w-3xl` glass card with a top radial accent wash,
   centered `text-lg sm:text-xl font-medium` quote, avatar + name/role, and prev/next round buttons
   around pill pagination dots (active `w-7 bg-accent-500`, rest `w-1.5 bg-ink-600`).
7. **Closing CTA** — a `card-hairline glass rounded-[2rem] px-6 py-16 sm:px-16 sm:py-20` panel,
   centered, with an accent radial from the top, a teal radial from the bottom, and `grid-lines
   opacity-40`. Contents: accent-tint pill, CTA h2, intro, primary + glass buttons, and a fine-print
   line with an underlined (`decoration-accent-500/40 underline-offset-4`) link.
8. **Footer** — `border-t border-ink-700/60` with a centered accent hairline on top.
   `grid gap-12 lg:grid-cols-[1.4fr_1fr_1fr_1fr]`: brand + blurb + round social buttons; then
   link columns headed by column labels, links `text-sm text-fog-300 hover:text-accent-400`. A
   `mt-14 border-t pt-10` band (newsletter in the reference), then a bottom bar `mt-10 border-t pt-6`:
   copyright + legal links left, ping-dot status line right, all `text-xs text-fog-500`.

HUI mapping: Showcase → case study, Why → benefits with their proof, Process → the daily loop,
Testimonials → only when real, permissioned quotes exist (`src/content/proof.ts`), FAQ sits before
the closing CTA in a glass panel.

---

## 5. Motion

- Defaults: `150ms cubic-bezier(.4,0,.2,1)`; color transitions 300ms; surface changes 500ms.
- Reveal on scroll: `opacity 0 → 1`, `translateY(24px) → 0` (28px for timeline steps). The hero h1
  reveals word by word from `blur(8px) translateY(28px)`.
- Keyframes: `marquee` (42s linear), `pulse-ring` (3.2s ease-out), `float` (±18px), `shimmer`.
- All of it is disabled under `prefers-reduced-motion: reduce`.
