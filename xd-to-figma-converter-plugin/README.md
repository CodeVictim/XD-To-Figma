# XD to Figma Converter

Figma plugin that converts Adobe XD files (`.xd`) to Figma — **fully local, no server uploads, no cost, no account required**.

---

## What It Converts

| XD Feature | Figma Output |
|---|---|
| Artboards | Frames (one Figma page per artboard) |
| Rectangles | Rectangles with fills, strokes, corner radius |
| Ellipses | Ellipses |
| Lines | Lines |
| Paths / vectors | Vector nodes (via SVG path import) |
| Text | Editable text nodes — font, size, color, alignment, letter spacing, line height, underline, strikethrough |
| Groups | Frames |
| Scrollable groups | Frames with `clipsContent = true` |
| Solid fills | Solid paints |
| Linear gradients | Gradient linear paints |
| Radial gradients | Gradient radial paints |
| Embedded images | Image fills |
| Drop shadows | Drop shadow effects |
| Inner shadows | Inner shadow effects |
| Blur effects | Layer blur effects |
| Blend modes | Mapped to closest Figma equivalent |
| Opacity | Node opacity |
| Strokes | Solid strokes with align (inside / outside / center) |
| Master components (symbols) | Figma Components on `⚙️ XD Components` page |
| Component instances (syncRefs) | Figma Instances |

---

## Known Limitations

**Graceful degradation — nothing crashes. Unknown elements become placeholder frames or are silently skipped.**

| Limitation | What happens |
|---|---|
| **Prototype interactions** | Silently skipped — XD interaction links have no Figma equivalent |
| **Repeat Grids** | Decomposed into individual duplicated frames — visually correct, no longer a linked grid |
| **Boolean / compound shapes** | Children are rendered individually as a flat group — the boolean operation (union / subtract / intersect) is not preserved |
| **Clipping masks** | Treated as a plain group — the clip is not applied |
| **Inner glow effect** | Skipped — XD inner glow has no direct Figma equivalent (inner *shadow* is supported) |
| **Missing fonts** | Falls back to Inter — text layout may shift if font metrics differ significantly |
| **XD plugin data** | Elements created by third-party XD plugins are unknown node types and are silently skipped |
| **Per-side strokes** | Not applicable — XD's format does not support per-side stroke widths. Designers who need single-side borders in XD use individual LINE nodes, which are fully converted |

---

## Install & Build

```bash
npm install
npm run build
```

This produces:
- `dist/code.js` — compiled plugin logic
- `dist/ui.html` — UI with fflate ZIP library inlined

---

## Load Into Figma

1. Open **Figma Desktop**
2. **Plugins → Development → Import plugin from manifest...**
3. Select `manifest.json` from this directory
4. The plugin appears under **Plugins → Development → XD to Figma Converter**

---

## Usage

1. Run the plugin in any Figma file
2. Drag your `.xd` file onto the drop zone (or click to browse)
3. Watch the conversion log — progress is reported artboard by artboard
4. When complete, each artboard appears as a new Figma page in the current file
5. Master components land on a separate `⚙️ XD Components` page

---

## Architecture

```
[ui.html — browser iframe]
  FileReader  →  reads raw .xd bytes
  fflate      →  unzips the XD archive (it's a ZIP file)
  JSON parser →  reads all graphicContent.agc artboard files
               →  extracts embedded image bytes
  postMessage →  sends structured data to the main plugin thread

[dist/code.js — Figma plugin sandbox]
  Phase 1: Parse resources/ → build master components on ⚙️ XD Components page
  Phase 2: For each artboard → create a Figma page → build node tree recursively
  Reports progress back to UI after each artboard
```

The split is required: the UI iframe has browser APIs (`FileReader`, `ArrayBuffer`) while the main thread has Figma API access (`createFrame`, `createText`, etc.).

---

## Rebuilding After Code Changes

```bash
npm run build
```

Then in Figma: right-click the plugin → **Reload plugin** (or close and reopen).
