# XD to Figma Converter — How We Built It

> Built March 2026. Plugin version: 1.0.0.

---

## The Core Insight: An XD File Is Just a ZIP

The discovery that made this possible: Adobe XD `.xd` files are standard ZIP archives.
Inside them, artboard content is stored as JSON files with an `.agc` extension
(`graphicContent.agc`). No special Adobe SDK, no license, no server — just a ZIP
parser and JSON reader. Everything runs 100% locally inside the Figma plugin sandbox.

---

## Architecture

The plugin is split across two execution contexts — this is a Figma plugin requirement.
The UI iframe has browser APIs; the main thread has Figma API access. Neither can touch
the other's APIs directly.

```
ui.html  (browser iframe)
  ├─ User drops .xd file onto the drop zone
  ├─ FileReader reads raw bytes into ArrayBuffer
  ├─ unzipAsync()
  │    └─ Parses ZIP Central Directory manually (EOCD → CD entries → Local File Headers)
  │    └─ Decompresses DEFLATE entries using browser-native DecompressionStream API
  ├─ parseXD()
  │    ├─ Reads manifest → finds artboard UUID paths
  │    ├─ Reads each artboard's graphicContent.agc → extracts JSON node trees
  │    ├─ Reads resources/graphics/graphicContent.agc → master component symbols
  │    └─ Extracts embedded image bytes from resources/ and artwork/ paths
  ├─ collectFontFamilies() → scans all nodes for font family names
  ├─ postMessage { type: 'check-fonts' } → main thread checks which are installed
  ├─ [Font mapping UI shown if any fonts are missing]
  └─ postMessage { type: 'xd-parsed', data, fontMap } → sends everything to main thread

code.ts  (Figma plugin sandbox)
  ├─ convertXDToFigma() — orchestration
  │    ├─ Resets all module-level state (indexes, caches, component maps)
  │    ├─ indexResources() — builds two indexes across ALL artboards + resources:
  │    │    ├─ g_resourcesIndex: symbolId → XDNode  (old XD component format)
  │    │    └─ g_syncMapIndex:   syncSourceGuid → XDNode  (new XD component format)
  │    ├─ Sorts artboards: design artboards first, catalogue artboards last
  │    └─ Per-artboard: createFrame → buildNodes() (recursive tree walk)
  ├─ buildSingleNode() — dispatches by node type:
  │    ├─ syncRef  → component instance (old or new format, with cycle guard)
  │    ├─ shape    → buildShapeNode() (rect / ellipse / line / path-as-SVG)
  │    ├─ text     → buildTextNode() (font resolution + paragraph alignment)
  │    └─ group / scrollableGroup → buildGroupNode() (frame + placeholder for external)
  ├─ applyFill()     — solid / linear gradient / radial gradient / image (pattern)
  ├─ applyStroke()   — color, width, align (inside/outside/center)
  ├─ applyEffects()  — drop shadow / inner shadow / layer blur
  ├─ applyBlendMode() — full XD→Figma blend mode map
  ├─ applyTransform() — tx/ty position + affine matrix rotation decomposition
  └─ autoSizeContainer() — outlier-filtered bounding box sizing
```

---

## The Hard Parts We Had to Solve

### 1. The ZIP Parser (No External Dependency)

Early versions used `fflate` (still listed in `package.json` devDependencies from that era).
We dropped it and wrote a native parser using the browser's built-in
`DecompressionStream('deflate-raw')`. This eliminated the fflate injection step from
`build.js` and kept the plugin completely self-contained — no npm dependencies at runtime.

**How it works:**
1. Search backwards from end of file for the EOCD signature (`0x06054b50`)
2. Read the Central Directory count + offset from the EOCD record
3. Walk each Central Directory entry to get filename, compression method, and local offset
4. Jump to each Local File Header to find the actual data start
5. For `compression === 0` (STORE): use bytes directly
6. For `compression === 8` (DEFLATE): pipe through `DecompressionStream('deflate-raw')`

---

### 2. XD's Two Component Formats (Old + New)

XD has two different ways of storing component instances, and real files use both:

**Old format:**
- Instance node has `meta.ux.symbolId`
- Master is in `resources/graphics/graphicContent.agc`, indexed by the same `symbolId`
- Index: `g_resourcesIndex`

**New format (SSG — Sync Source Guid):**
- Instance node has `syncSourceGuid`
- Master node has `meta.ux.syncMap: { [syncSourceGuid]: childGuid }`
- Index: `g_syncMapIndex`

We built two parallel indexes and try both on every `syncRef` node.

**The hard-won priority rule:** Leaf-content masters always win over pure-syncRef masters.

XD files contain a "Master Components" artboard that acts as a catalogue — it holds
skeleton/reference versions of every component. These skeleton versions get indexed first
(they appear first in the file). Later artboards contain the actual shapes and text.
Without the priority rule, the skeleton versions would always win, and every component
instance would render empty. The fix: when indexing, if the incoming node has direct
shape/text children (a "leaf-content master"), it overwrites any existing pure-syncRef entry.

---

### 3. Component Instance Resolution Order (Catalogue vs Design Artboards)

XD files have two types of artboards:
- **Design artboards** — the actual screens (login, dashboard, forms). These contain
  the real shapes and text that define what components look like.
- **Catalogue artboards** — grids showing all component variants (buttons, modals, chips).
  These only contain `syncRef` instances that reference masters in the design artboards.

**The problem:** If a catalogue artboard is processed before its design artboards,
its component references resolve to nothing (the masters haven't been built yet).

**The fix: `pureInstanceRatio()`**

Before processing, we score each artboard by what fraction of its top-level groups
contain *only* `syncRef` children. If >50%, it's a catalogue. We stable-sort artboards
so design artboards come first, catalogue artboards come last. Processing order:
design artboards → masters get built → catalogue artboards → instances resolve correctly.

We also set `g_allowProxy = true` only during catalogue artboard processing. The proxy
system does name-prefix matching to find a visually similar already-built component as
a stand-in when an exact match isn't found (e.g. "button.default.large" → finds
"button.default.medium" and resizes it).

---

### 4. SVG Paths With Non-Zero Origins

Font Awesome icon glyphs and custom vector paths often have bounding boxes that don't
start at `(0, 0)`. A glyph rendered above baseline might have `y = -225`. Figma's
`createNodeFromSvg()` sizes the resulting frame from the SVG `viewBox`, not the actual
path coordinates. If the viewBox is `0 0 100 100` but the path starts at `y=-225`,
the path is clipped and invisible.

**The fix:**
1. `estimatePathBBox()` — a full SVG path command parser. Handles all commands:
   M/m, L/l, H/h, V/v, C/c, S/s, Q/q, T/t, A/a, Z/z (absolute and relative variants).
   Returns the true min/max bounding box including negative coordinates.
2. Translate the path by `(-bBox.x, -bBox.y)` inside the SVG `transform` attribute,
   so the path sits at origin `(0,0)` in a correctly-sized viewBox.
3. Store the original offset in `g_svgPathOffsets` (keyed by Figma node ID).
4. After `applyTransform()`, re-add the stored offset so the frame lands at the
   correct visual position on the artboard.

---

### 5. `autoSizeContainer` Outlier Detection

XD sometimes places component children at extreme canvas coordinates (e.g. `x = 15013px`)
as a layout artifact of how it stores global positions. Without protection, this inflates
every affected component frame to 15000px wide, completely breaking the layout.

**The fix:** Statistical outlier exclusion using median center distance.
1. Compute the center point `(cx, cy)` of every child's bounding box
2. Find the median center across all children
3. Exclude any child whose center is more than 3000px from the median
4. Size the container from the "core" bounding box (remaining children only)
5. The outlier children stay in the node tree — we never delete them — but don't affect
   the container's size

The 3000px threshold handles genuinely large real components while excluding the
10,000–30,000px layout artifacts.

---

### 6. Text Baseline vs Top-Left Positioning

XD's "positioned" text mode stores `transform.ty` as the **baseline** Y position.
Figma needs the **top** of the bounding box.

**The fix:** Subtract `fontSize × 0.72` from the Y coordinate. This approximates the
ascender height (the distance from baseline to top of the tallest character) for most
fonts. It's an approximation — exact ascender metrics require loading the font — but
it works reliably across all fonts we tested.

Additionally, `paragraphs[0].lines[0][0].x` stores the horizontal offset from the
text anchor to the first character's left edge. For center or right-aligned text, the
anchor is not the left edge of the text, so this offset must be applied to X as well.

---

### 7. The Font Resolution System

Rather than crashing on missing fonts, we built a three-tier resolution system:

```
1. User font map (from the UI's "Missing Fonts" panel — explicit overrides)
   ↓ if no override:
2. Figma's available font cache (built once via listAvailableFontsAsync())
   ↓ finds family:
3. findClosestStyle() — scores available styles by:
     (a) italic match (highest priority — weight 20)
     (b) weight proximity (ranks: Thin → ExtraLight → Light → Regular →
         Medium → SemiBold → Bold → ExtraBold → Black)
   ↓ family completely missing:
4. Inter Regular fallback + warning in the log
```

Icon fonts (Font Awesome, Material Icons, Ionicons) get a specific warning message
noting that icons will appear as text characters until the font is installed in Figma.

The font cache is built once per plugin session (expensive `async` API call) and reused
across all artboards.

---

### 8. Cycle Guard for Recursive Component Resolution

XD components can nest: a master can contain syncRef children that themselves reference
other masters. In some XD files, this creates cycles (A references B, B references A).

**The fix:** `g_resolvingSymbols` — a `Set` of master node IDs currently being built.
Before building any master component, add its ID to the set. If a syncRef tries to
build the same master while it's already in progress, return `null` immediately. Remove
the ID from the set after building completes.

---

## Build System

```bash
npm install          # installs TypeScript compiler + @figma/plugin-typings
npm run build        # = tsc && node build.js
```

**What `tsc` does:** Compiles `src/code.ts` → `dist/src/code.js` (or directly to `dist/`).

**What `build.js` does:**
1. Moves `dist/src/code.js` → `dist/code.js` (flattens the tsc output directory)
2. Copies `ui.html` → `dist/ui.html`

No bundler (webpack, esbuild, rollup). TypeScript's compiler handles `code.ts` directly.
`ui.html` is vanilla JS — no framework, no imports, no build step needed.

**Result:** Two files that Figma loads:
- `dist/code.js` — the plugin main thread
- `dist/ui.html` — the plugin UI panel

`manifest.json` is loaded from the root directory (not dist/) and points to both.

---

## Installing / Reloading

**First install:**
1. Open Figma Desktop
2. Plugins → Development → Import plugin from manifest…
3. Select `manifest.json` from the project root

**After code changes:**
```bash
npm run build
```
Then in Figma: right-click the plugin → Reload plugin (or close and reopen).

---

## What It Deliberately Does Not Convert

These are conscious decisions, not bugs. Everything listed degrades gracefully.

| XD Feature | What Happens |
|---|---|
| Prototype / interaction links | Silently skipped — no Figma equivalent |
| Boolean operations (union/subtract/intersect) | Children rendered flat as a group |
| Clipping masks | Treated as a plain group — clip not applied |
| Inner glow effect | Skipped — only inner *shadow* is supported |
| Repeat grids | Decomposed into individual duplicated frames |
| External library components | Light blue placeholder frame with component name label |
| Missing fonts | Closest installed style used, or Inter Regular with log warning |
| XD plugin data (third-party nodes) | Unknown type → silently skipped |
| Per-side strokes | Not applicable — XD doesn't have per-side stroke widths |

---

## What It Successfully Converts

| XD Feature | Figma Output |
|---|---|
| Artboards | Frames, laid out side-by-side on one page |
| Rectangles | Rectangles — fills, strokes, all 4 corner radii |
| Ellipses | Ellipses |
| Lines | Lines with correct length + rotation |
| Paths / vectors | Vector nodes via SVG (full path command parsing) |
| Text | Editable TextNodes — font, size, color, alignment, letter spacing, line height, underline, strikethrough |
| Groups | Frames (auto-sized to children) |
| Scrollable groups | Frames with `clipsContent = true` |
| Solid fills | SOLID paints |
| Linear gradients | GRADIENT_LINEAR paints with correct transform matrix |
| Radial gradients | GRADIENT_RADIAL paints |
| Embedded images | IMAGE fills (pattern fills resolved by UID) |
| Drop shadows | DROP_SHADOW effects |
| Inner shadows | INNER_SHADOW effects |
| Layer blur | LAYER_BLUR effects |
| Blend modes | Full map: multiply, screen, overlay, darken, lighten, color-dodge, color-burn, hard-light, soft-light, difference, exclusion, hue, saturation, color, luminosity |
| Opacity | Node-level opacity |
| Strokes | Solid strokes — color, width, inside/outside/center align |
| Rotation | Decomposed from affine matrix `atan2(b, a)` |
| Master components (symbols) | Figma ComponentNodes on `⚙️ XD Components` page |
| Component instances (syncRef) | Figma InstanceNodes linked to their ComponentNode |

---

## File Map

```
xd-to-figma-converter/
├── manifest.json          Plugin registration (editorType: figma, networkAccess: none)
├── package.json           Build scripts, TypeScript + Figma typings deps
├── tsconfig.json          TypeScript config
├── build.js               Post-tsc: flatten output + copy ui.html
├── ui.html                Drop zone UI + ZIP parser + XD JSON parser (vanilla JS)
├── src/
│   └── code.ts            All Figma-side logic — 1765 lines of TypeScript
└── dist/                  Build output (loaded by Figma)
    ├── code.js            Compiled plugin main thread
    └── ui.html            Copied UI panel
```
