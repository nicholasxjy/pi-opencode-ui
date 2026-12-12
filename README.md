# pi-opencode-ui

OpenCode v2-style interactive UI, dual dark/light themes, and high-performance streaming presentation for [Pi](https://github.com/earendil-works/pi).

## Features

- **Welcome & Header (`src/header.ts`)**: Centered OpenCode v2 ASCII block logo on fresh sessions, collapsing cleanly to a single-line header once conversation begins.
- **Prompt Card (`src/editor.ts`)**: Left `┃` accent bar, SGR-safe tinted surface (`promptBg`), inline metadata row (`Agent · Model Provider · Variant`), bottom half-block cap (`╹▀`), `!` Shell mode visual indicator, and styled `/` & `@` autocomplete.
- **Responsive Status Footer (`src/footer.ts`)**: Async git branch (`cwd:branch`), live working spinner + `esc` interrupt confirmation, session context usage & cost, and narrow-terminal priority truncation (`Context > Cost > Key hints > Branch`).
- **Output Stream & Tool Cards (`src/stream-decorator.ts`, `src/tools.ts`, `src/entry-footer.ts`)**:
  - `UserMessage`: Left `┃` accent bar + `bgPanel` tinted block with `OSC 133` marker & `WeakMap` array-identity caching.
  - `AssistantMessage`: 3-column alignment + collapsed `+ Thought: <summary> · <duration>` header + turn footer (`Agent · Model · Duration`).
  - `InlineTool` (`read`, `grep`, `find`, `ls`, `web_fetch`, `web_search`) & `BlockTool` (`bash`, `write`, `edit` colored diffs) with 24-line collapsed preview and 30fps coalesced streaming frames.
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
