# pi-opencode-ui

OpenCode v2-style interactive UI, dual dark/light themes, and high-performance streaming presentation for [Pi](https://github.com/earendil-works/pi).

## Features

- **Welcome & Header (`src/header.ts`)**: Centered OpenCode v2 ASCII block logo on fresh sessions, collapsing cleanly once conversation begins (showing only session name when set).
- **Prompt Card (`src/editor.ts`)**: Outer 2-col framing, left `┃` accent bar (`primary` blue / `secondary` purple in `!` shell mode), elevated `promptBg` surface (`#202020` / `#eeeeee`), breathing metadata row (`Agent · Model Provider · Variant`), bottom half-block cap (`╹▀`), `Esc` shell-exit & 5s double-`Esc` interrupt, and dual-rail styled `/` & `@` autocomplete.
- **Responsive Status Footer (`src/footer.ts`, `src/spinner.ts`)**: Async git branch (`cwd:branch`), live 8-cell Knight Rider block scanner (`■`/`⬝`) + `esc interrupt` / `esc again to interrupt`, formatted context (`48.2K (24%)`) & cost (`$0.14`), and narrow-terminal priority truncation (`Context > Cost > Key hints > Branch`).
- **Output Stream & Tool Cards (`src/stream-decorator.ts`, `src/tools.ts`, `src/entry-footer.ts`)**:
  - `UserMessage`: Outer 2-col framing + left `┃` accent bar + `bgPanel` tinted block with `OSC 133` marker & `WeakMap` array-identity caching.
  - `AssistantMessage`: Aligned content column (col 5) + collapsed `+ Thought: <summary> · <duration>` header + turn footer (`Agent · Model · Duration`).
  - `InlineTool` (`read`, `grep`, `find`, `ls`, `web_fetch`, `web_search`) & `BlockTool` (`bash` with 10-line tail collapse, `codemode` with highlighted scripts and nested call status, `write` with 24-line syntax preview, `edit` with line-numbered `PatchDiff` & colored gutters, plus `!`/`!!` `BashExecutionComponent` framing) with 30fps coalesced streaming frames.
- **Dark / Light Themes (`themes/opencode-dark.json`, `themes/opencode-light.json`)**: WCAG-calibrated OpenCode v2 palettes that follow terminal appearance automatically and support runtime switching via `/opencode-theme [auto|dark|light]`.

## Usage

```bash
pi install /Users/nick/Projects/pi-opencode-ui
# or test locally without installing:
pi -e ./src/index.ts
```

Switch themes at runtime inside Pi:

```text
/opencode-theme auto
/opencode-theme dark
/opencode-theme light
```

## Development & Verification

```bash
npm install
npm run check   # TypeScript typecheck (strict + erasableSyntaxOnly)
npm test        # Theme schema/WCAG, @xterm/headless invariants & snapshots, component lifecycle
npm run bench   # High-load streaming benchmark (regular & fullscreen, 0 sync I/O check)
```
