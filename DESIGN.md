# Pi Console Design System (`DESIGN.md`)

## 1. Visual Theme & Design Reading
- **Page Role**: Local AI coding agent configuration and session reading workbench for Chinese-speaking `pi` CLI power users (`127.0.0.1:7788`).
- **Dials**: Variance `4/10` (predictable functional precision) · Motion `3/10` (snappy `≤ 180ms` feedback, no choreography noise) · Density `6/10` (compact yet breathable).
- **DNA Donors**:
  - **Linear** (Dark surface ladder `#0b0c0e` → `#0f1115` → `#14171c` → `#1b1f27`, moonlight translucent borders `rgba(255,255,255,0.08)`, layered inset-highlight card shadows, single cool-blue accent `#6e9bf5`).
  - **OpenCode** (Monospace voice for file paths, models, token/cost metrics with `tabular-nums`, code blocks, and compact `6px / 10px / 12px` radius scale).

## 2. Color Palette & Contrast Roles
- **Surfaces**:
  - `--bg`: `#0b0c0e` (canvas)
  - `--sidebar`: `#0f1115` (navigation rail)
  - `--panel`: `#14171c` (cards, metrics strip, detail pane)
  - `--panel-2`: `#1b1f27` (active/hover surfaces, code headers)
  - `--panel-3`: `#222732` (pressed/elevated controls)
  - `--input-bg`: `#0d0f13` (inputs, recessed areas)
- **Borders**:
  - `--line-subtle`: `rgba(255, 255, 255, 0.05)`
  - `--line`: `rgba(255, 255, 255, 0.08)`
  - `--line-strong`: `rgba(255, 255, 255, 0.14)`
- **Text (Dark-Mode AAA Legibility)**:
  - `--text`: `rgba(255, 255, 255, 0.90)` (primary body & headings)
  - `--text-2`: `rgba(255, 255, 255, 0.66)` (secondary descriptions & notes)
  - `--dim`: `rgba(255, 255, 255, 0.56)` (metadata, captions)
  - `--muted`: `rgba(255, 255, 255, 0.42)` (placeholders, subtle hints)
- **Semantic Accents**:
  - `--accent`: `#6e9bf5` (primary interactive focus & active tint)
  - `--ok`: `#34d399` (enabled, connected, assistant badge)
  - `--warn`: `#f0b45a` (unsaved dirty state, cautions, tool badge)
  - `--danger`: `#ef6b6b` (errors, destructive actions)

### 2b. Light Theme (`html[data-theme="light"]`) & Switcher
- **Theme Switcher**: Grouped inside sidebar bottom `#appPrefsPopover` (`浅色` / `深色` / `自动`), persisted in `localStorage("pi-console.theme")` (`"system"` follows `prefers-color-scheme`), pre-initialized in `<head>` alongside `<meta name="theme-color">` to eliminate first-paint flash.
- **Light Surfaces (Codex crisp default / Claude warm override)**:
  - Codex Light: `--bg`: `#ffffff` · `--sidebar`: `#f7f7f8` · `--panel`: `#ffffff` · `--panel-2`: `#f4f5f7` · `--send-bg`: `#14181f`
  - Claude Light: `--bg`: `#faf9f5` · `--sidebar`: `#f3f1ea` · `--panel`: `#ffffff` · `--panel-2`: `#f4f1ea` · `--send-bg`: `#c6613f`
- **Light Borders & Text**:
  - `--line-subtle`: `rgba(15, 23, 42, 0.06)` · `--line`: `rgba(15, 23, 42, 0.10)` · `--line-strong`: `rgba(15, 23, 42, 0.18)`
  - `--text`: `#14181f` · `--text-2`: `#374151` · `--dim`: `#4b5563` · `--muted`: `#6b7280`
- **Light Semantic Accents**: `--accent`: `#2563eb` (Codex) / `#c6613f` (Claude) · `--ok`: `#0f9f6e` · `--warn`: `#b45309` · `--danger`: `#dc2626`

### 2c. Dual Style Switch (`html[data-style="claude" | "codex"]`)
- **Style Switcher**: `#styleSwitch` toggles **Claude** (warm paper `#faf9f5` / charcoal `#191816`, flat chronological `#chatRailList`, terracotta accent) vs **Codex** (crisp white `#ffffff` / slate `#0b0c0e`, project-folder grouped `#chatRailList`, ink/blue circular send control). Persisted in `localStorage("pi-console.style")`.

## 3. Typography & Chinese UI Rules
- **UI & Chinese Sans**: `-apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif`
- **Monospace**: `ui-monospace, "SF Mono", "Cascadia Code", "JetBrains Mono", Consolas, monospace`
- **Scale & Weights**:
  - Page H1: `18px` / `600`
  - Section H2: `14px` / `600`
  - UI & List body: `14px` / `1.55` / `400–500`
  - Conversation reading body: `var(--reader-size, 15px)` (`14 / 15.5 / 17px` stepper) / `1.75` / `400` (`max-width: 72ch`)
  - Meta, pills & badges: `12px` minimum for readable labels (`11px` only for secondary mono tags)
  - Metrics: `font-variant-numeric: tabular-nums`
  - **Strict prohibitions**: No `font-style: italic`, no `font-weight: 700` on Chinese text, no negative `letter-spacing` on Chinese.

## 4. Layout, Scroll Isolation & Guardrails
- **No Left Accent Bars (P-38)**: Never use `border-left` or `inset` left stripes for selection or card emphasis. Use full-border tinting, surface elevation, and semantic pill badges.
- **Workspace Scroll Isolation (P-39)**: Desktop (`> 980px`) locks shell height to `100dvh`; sidebar fills full height; on Sessions tab, left list and right message feed scroll independently (`min-height: 0; overflow-y: auto; overscroll-behavior: contain;`), with `.session-item { flex: 0 0 auto; }` so cards never compress. Mobile (`≤ 980px`) collapses cleanly into single-column page scroll.
- **Native Controls**: `color-scheme: dark` (and `color-scheme: light` when `html[data-theme="light"]`), dynamic `<meta name="theme-color">`, and theme-aware custom checkboxes (`--check-svg`).
- **Motion & A11y**: No `transition: all`, no `ease-in`, hover effects gated by `@media (hover: hover) and (pointer: fine)`, full `@media (prefers-reduced-motion: reduce)` fallback, crisp `:focus-visible` ring.

## 5. Sessions Reader Ergonomics
- **Reader-First Header**: Compact `.sessions-header` + condensed `.session-detail-top` where secondary display/action controls collapse cleanly into `#sessSettingsPopover` (`#sessSettingsBtn`).
- **Reading Controls & Baseline Timeline**: Focus Reading Mode (`html.session-focus`), font stepper (`14 / 15.5 / 17px`), Prev/Next (`[` / `]`), and right-side floating user message baseline (`.turn-rail` + `.turn-preview-pop`).
- **Full Markdown & Offline Mermaid**: Zero-XSS Markdown (`renderMdProse`, aligned tables, task lists, safe HTTP links) plus lazy-loaded local `mermaid@10.9.3` SVG rendering synced across all 4 style×theme palettes with zoom modal (`#mermaidZoomDialog`).

## 6. Unified Desktop Shell & Live Web Chat Workbench
- **Single Collapsible Sidebar (`252px`)**: Consolidates navigation tabs, style-adaptive history (`最近对话` in Claude vs project-grouped `项目与对话` in Codex), expandable search/project filter (`#sbChatsFilter`), and single-row footer popover (`#appPrefsPopover`).
- **Minimal Chat Chrome & Floating Composer**: Quiet header (`#chatTitleBtn` + `#chatMoreBtn` popover), calm welcome prompt pills, flat inline assistant prose, right-side baseline + scroll-to-bottom button, and rounded frosted floating composer (`+` attach, ghost selects, circular send/stop controls).
