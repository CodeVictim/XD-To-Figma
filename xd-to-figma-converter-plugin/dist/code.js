"use strict";
/// <reference types="@figma/plugin-typings" />
/** XD nodes store children either at node.children or node.group.children */
function getXDChildren(node) {
    return node.children || (node.group && node.group.children) || [];
}
// Module-level index of all XD symbol masters, keyed by symbolId.
// Reset at the start of each conversion so stale data never leaks.
const g_resourcesIndex = new Map();
// New-format XD component index: maps syncSourceGuid → master XDNode.
// Built by scanning all nodes with a non-empty syncMap — each key in
// syncMap is a syncSourceGuid that instances use to reference this master.
const g_syncMapIndex = new Map();
// Figma ComponentNode cache: maps XD master node.id → Figma ComponentNode.
// Each unique XD master is built once as a Figma component; every syncRef
// that references it creates an instance via component.createInstance().
const g_masterComponents = new Map();
// Secondary name-based index for visual proxy lookups.
// Populated whenever a ComponentNode is successfully built and stored in g_masterComponents.
// Used to find approximate visual stand-ins for unresolvable (external-library) components.
const g_masterComponentsByName = new Map();
// The hidden page that holds all generated master ComponentNodes.
// Created once per conversion and removed if empty at the end.
let g_componentsPage = null;
// Gate for the visual proxy system. Only active when converting the "Master Components"
// artboard (processed last). Prevents wrong-color substitutions in Buttons/Modals/etc.
let g_allowProxy = false;
// Cycle guard: tracks node IDs currently being built as components to prevent
// infinite recursion when master children are themselves syncRefs pointing
// back to the same master (or to each other).
const g_resolvingSymbols = new Set();
// Module-level map recording normalization shifts applied by autoSizeContainer.
// When autoSizeContainer normalizes children to (0,0), it stores the original
// minX/minY here so buildNodes can shift the container's own position to compensate.
// Keyed by Figma node ID. Cleared at the start of each conversion.
const g_pendingShifts = new Map();
// When an SVG path's bBox has a non-zero origin (e.g. FA icon glyphs at y=225),
// we translate the path to (0,0) in the SVG viewBox so the frame is correctly sized,
// then store the bBox origin here so buildNodes can re-add it after applyTransform.
// Keyed by Figma node ID. Cleared at the start of each conversion.
const g_svgPathOffsets = new Map();
// ── Font system ──────────────────────────────────────────────────────────────
// Cache of family → available style names, populated once per session via
// listAvailableFontsAsync(). Reset at the start of each conversion.
let g_fontCache = null;
// User-provided font mapping: XD family name → { family, style } to use in Figma.
// Populated from the check-fonts UI before conversion starts.
const g_fontMap = new Map();
// ── Ordered weight buckets (thin → black) for closest-match scoring ──────────
const WEIGHT_ORDER = [
    ['Thin', 'Hairline', 'Ultra Thin', 'UltraThin'],
    ['ExtraLight', 'Extra Light', 'Ultra Light', 'UltraLight'],
    ['Light'],
    ['Regular', 'Book', 'Roman', 'Normal', 'Text', 'Retina', 'Standard'],
    ['Medium', 'Demi'],
    ['SemiBold', 'Semi Bold', 'DemiBold', 'Demi Bold'],
    ['Bold'],
    ['ExtraBold', 'Extra Bold', 'UltraBold', 'Ultra Bold', 'Heavy'],
    ['Black', 'Poster'],
];
function weightIndex(styleName) {
    const base = styleName.replace(/\s*(italic|oblique)\s*/gi, '').trim();
    for (let i = 0; i < WEIGHT_ORDER.length; i++) {
        if (WEIGHT_ORDER[i].some(w => w.toLowerCase() === base.toLowerCase()))
            return i;
    }
    return 3; // Default to Regular weight index
}
function hasItalic(styleName) {
    return /italic|oblique/i.test(styleName);
}
/**
 * Given a list of available Figma style names and a requested XD style name,
 * return the best available match. Scores by italic-match (highest priority)
 * then by weight proximity.
 */
function findClosestStyle(available, requested) {
    if (available.length === 0)
        return 'Regular';
    if (available.includes(requested))
        return requested;
    // Case-insensitive exact match
    const reqLower = requested.toLowerCase();
    const caseMatch = available.find(s => s.toLowerCase() === reqLower);
    if (caseMatch)
        return caseMatch;
    const reqItalic = hasItalic(requested);
    const reqWeight = weightIndex(requested);
    let bestStyle = available[0];
    let bestScore = -Infinity;
    for (const style of available) {
        let score = 0;
        if (hasItalic(style) === reqItalic)
            score += 20; // italic match is paramount
        score -= Math.abs(weightIndex(style) - reqWeight) * 5; // prefer closer weight
        if (score > bestScore) {
            bestScore = score;
            bestStyle = style;
        }
    }
    return bestStyle;
}
/**
 * Resolve a (family, style) pair to one that is actually available in Figma.
 * Checks g_fontMap (user overrides) first, then the live font cache.
 * Always returns a loadable { family, style }.
 */
async function resolveFont(rawFamily, rawStyle, warn) {
    // 1. User-supplied mapping overrides everything
    if (g_fontMap.has(rawFamily)) {
        return g_fontMap.get(rawFamily);
    }
    // 2. Build font cache lazily (once per plugin session)
    if (!g_fontCache) {
        const all = await figma.listAvailableFontsAsync();
        g_fontCache = new Map();
        for (const f of all) {
            const fam = f.fontName.family;
            if (!g_fontCache.has(fam))
                g_fontCache.set(fam, []);
            g_fontCache.get(fam).push(f.fontName.style);
        }
    }
    const normalized = normalizeFontStyle(rawStyle);
    // 3. Exact family match
    let styles = g_fontCache.get(rawFamily);
    // 4. Case-insensitive family match
    if (!styles) {
        const lower = rawFamily.toLowerCase();
        for (const [fam, ss] of g_fontCache) {
            if (fam.toLowerCase() === lower) {
                styles = ss;
                break;
            }
        }
    }
    if (styles && styles.length > 0) {
        const best = findClosestStyle(styles, normalized);
        if (best !== normalized) {
            warn(`   ℹ️  "${rawFamily} ${normalized}" → using "${rawFamily} ${best}" (closest match)`);
        }
        return { family: rawFamily, style: best };
    }
    // 5. Family completely unavailable
    const familyLower = rawFamily.toLowerCase();
    const isIconFont = familyLower.includes('font awesome') ||
        familyLower.includes('fontawesome') ||
        familyLower.includes('material icon') ||
        familyLower.includes('ionicon');
    if (isIconFont) {
        warn(`   ⚠️  Icon font "${rawFamily}" not installed — icons show as text. Install in Figma to fix.`);
    }
    else {
        warn(`   ⚠️  Font "${rawFamily}" not installed — using Inter Regular.`);
    }
    return { family: 'Inter', style: 'Regular' };
}
/** Recursively index all XD nodes that carry a symbolId into g_resourcesIndex,
 *  and all nodes with a syncMap into g_syncMapIndex (new XD component format).
 *
 *  We index ALL masters regardless of whether they have direct leaf children,
 *  because XD uses multi-level component nesting: a master may contain only
 *  syncRef children that themselves resolve to leaf content. Removing the old
 *  hasLeafChild restriction raises SSG resolution from ~21% to 100%. */
function indexResources(nodes) {
    var _a, _b, _c, _d;
    for (const node of nodes) {
        if ((_b = (_a = node.meta) === null || _a === void 0 ? void 0 : _a.ux) === null || _b === void 0 ? void 0 : _b.symbolId) {
            const sid = node.meta.ux.symbolId;
            const existing = g_resourcesIndex.get(sid);
            if (!existing) {
                g_resourcesIndex.set(sid, node);
            }
            else {
                // Prefer leaf-content master over pure-syncRef master (same priority rule as g_syncMapIndex).
                // Master components artboard is processed before Buttons/Modals/Tooltips, so its
                // pure-syncRef versions get indexed first. The leaf versions in later artboards must win.
                const existingChildren = getXDChildren(existing);
                const existingHasLeaf = existingChildren.some(ch => ch.type === 'shape' || ch.type === 'text' || ch.type === 'path' ||
                    ch.type === 'ellipse' || ch.type === 'rect' || ch.type === 'line');
                if (!existingHasLeaf)
                    g_resourcesIndex.set(sid, node);
            }
        }
        // New format: index every master whose syncMap declares SSG slots.
        // Priority rule: a master with direct leaf children (shapes/text) always wins
        // over a pure-syncRef master, regardless of processing order. This matters
        // because the "Master components" artboard is processed before the "Buttons"
        // artboard: its pure-syncRef versions of button.default.medium etc. get
        // indexed first, then the leaf-content versions in Buttons would never
        // overwrite them — causing every resolution to hit a false cycle. By preferring
        // leaf-content masters we ensure the renderable version always takes priority.
        const syncMap = (_d = (_c = node.meta) === null || _c === void 0 ? void 0 : _c.ux) === null || _d === void 0 ? void 0 : _d.syncMap;
        if (syncMap) {
            const directChildren = getXDChildren(node);
            const hasLeaf = directChildren.some(ch => ch.type === 'shape' || ch.type === 'text' || ch.type === 'path' ||
                ch.type === 'ellipse' || ch.type === 'rect' || ch.type === 'line');
            for (const ssg of Object.keys(syncMap)) {
                const existing = g_syncMapIndex.get(ssg);
                if (!existing) {
                    g_syncMapIndex.set(ssg, node);
                }
                else if (hasLeaf) {
                    // Overwrite a pure-syncRef entry with this leaf-content master.
                    const existingChildren = getXDChildren(existing);
                    const existingHasLeaf = existingChildren.some(ch => ch.type === 'shape' || ch.type === 'text' || ch.type === 'path' ||
                        ch.type === 'ellipse' || ch.type === 'rect' || ch.type === 'line');
                    if (!existingHasLeaf)
                        g_syncMapIndex.set(ssg, node);
                }
            }
        }
        const children = getXDChildren(node);
        if (children.length > 0)
            indexResources(children);
    }
}
// ============================================================
// Plugin Entry
// ============================================================
figma.showUI(__html__, { width: 500, height: 600, themeColors: true });
figma.ui.onmessage = async (msg) => {
    var _a, _b;
    // ── Font availability check ──────────────────────────────
    // UI sends font families found in XD; we respond with which are missing.
    if (msg.type === 'check-fonts') {
        try {
            const all = await figma.listAvailableFontsAsync();
            // Cache for later use during conversion
            g_fontCache = new Map();
            for (const f of all) {
                const fam = f.fontName.family;
                if (!g_fontCache.has(fam))
                    g_fontCache.set(fam, []);
                g_fontCache.get(fam).push(f.fontName.style);
            }
            const cache = g_fontCache;
            const missing = ((_a = msg.families) !== null && _a !== void 0 ? _a : []).filter(f => !cache.has(f));
            figma.ui.postMessage({ type: 'font-check-result', missing });
        }
        catch (err) {
            // If listing fails, just proceed (font cache stays null, lazy-loaded later)
            figma.ui.postMessage({ type: 'font-check-result', missing: [] });
        }
        return;
    }
    // ── Main conversion ──────────────────────────────────────
    if (msg.type === 'xd-parsed') {
        const data = msg.data;
        // Apply user font mappings
        g_fontMap.clear();
        for (const [xdFamily, replacement] of Object.entries((_b = msg.fontMap) !== null && _b !== void 0 ? _b : {})) {
            g_fontMap.set(xdFamily, replacement);
        }
        try {
            await convertXDToFigma(data);
        }
        catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            figma.ui.postMessage({ type: 'error', message });
            figma.notify(`❌ Conversion failed: ${message}`, { error: true });
        }
    }
    else if (msg.type === 'cancel') {
        figma.closePlugin();
    }
};
// ============================================================
// Main Conversion Orchestrator
// ============================================================
async function convertXDToFigma(data) {
    var _a;
    const componentMap = new Map(); // kept for function signatures; always empty now
    const imageCache = new Map();
    // Reset all module-level state for this conversion
    g_resourcesIndex.clear();
    g_syncMapIndex.clear();
    g_masterComponents.clear();
    g_masterComponentsByName.clear();
    g_resolvingSymbols.clear();
    g_allowProxy = false;
    g_pendingShifts.clear();
    g_svgPathOffsets.clear();
    g_componentsPage = null;
    // Remove any leftover ⚙️ XD Components pages from previous/aborted runs.
    // Each conversion creates a fresh page; stale ones just clutter the document.
    for (const p of figma.root.children.filter(p => p.name === '⚙️ XD Components')) {
        try {
            p.remove();
        }
        catch ( /* ignore if already removed */_b) { /* ignore if already removed */ }
    }
    // Keep g_fontCache (built during check-fonts, expensive to rebuild)
    // Keep g_fontMap (user-supplied mappings for this file)
    // Index ALL symbol definitions — both from the resources library and from artboard nodes.
    // This means inline-expanded syncRefs can always find their master regardless of where
    // the component was defined in the XD file.
    if (data.resources && data.resources.length > 0) {
        indexResources(data.resources);
    }
    for (const artboard of data.artboards) {
        if (artboard.children.length > 0)
            indexResources(artboard.children);
    }
    if (g_resourcesIndex.size > 0 || g_syncMapIndex.size > 0) {
        sendProgress(`   Indexed ${g_resourcesIndex.size} symbol(s), ${g_syncMapIndex.size} component slot(s)`);
    }
    sendProgress(`📂 Starting conversion of "${data.fileName}"...`);
    sendProgress(`   Found ${data.artboards.length} artboard(s), ${data.images.length} image(s)`);
    // Cache all embedded images
    if (data.images.length > 0) {
        sendProgress(`🖼️  Caching ${data.images.length} embedded image(s)...`);
        for (const img of data.images) {
            try {
                const figmaImage = figma.createImage(img.bytes);
                imageCache.set(img.id, figmaImage);
            }
            catch (err) {
                sendProgress(`   ⚠️  Could not cache image "${img.id}": ${err}`);
            }
        }
    }
    // NOTE: Master component building is intentionally skipped.
    // XD component instances (syncRef nodes) are always inline-expanded so that
    // per-instance overrides (text, colour, visibility) are preserved correctly.
    // The ⚙️ XD Components page is no longer created.
    // Phase 2: Convert all artboards onto a single page, laid out side by side
    // (matching XD's canvas layout where all artboards live on one surface)
    figma.ui.postMessage({ type: 'set-total', count: data.artboards.length });
    // Find or create a single destination page named after the file
    const pageName = data.fileName.replace(/\.xd$/i, '').trim() || 'XD Import';
    let page = (_a = figma.root.children.find((n) => n.type === 'PAGE' && n.name === pageName)) !== null && _a !== void 0 ? _a : null;
    if (!page) {
        page = figma.createPage();
        page.name = pageName;
    }
    const ARTBOARD_GAP = 100; // px gap between frames on canvas
    let canvasX = 0;
    // Compute the "pure-instance ratio" of an artboard: the fraction of its top-level
    // group nodes whose children are ALL syncRef (component instance slots with no local
    // visual overrides). A high ratio means the artboard is a catalogue of component
    // previews rather than original artwork.
    //
    // Why this matters:
    //   - "Catalogue" artboards reference masters that are visually defined in other
    //     artboards. They benefit from being processed LAST so g_masterComponents is
    //     already populated and the proxy lookup has the most candidates.
    //   - "Design" artboards (login screens, dashboards, etc.) contain the actual shapes
    //     and text and should be processed FIRST to build the component cache.
    //
    // Threshold: >50% pure-instance groups → treat as catalogue (process last, allow proxy).
    // This is purely content-based — no artboard name assumptions.
    function pureInstanceRatio(children) {
        let groups = 0;
        let pureSync = 0;
        for (const node of children) {
            if (node.type !== 'group')
                continue;
            groups++;
            const kids = getXDChildren(node);
            if (kids.length > 0 && kids.every(c => c.type === 'syncRef'))
                pureSync++;
        }
        return groups > 0 ? pureSync / groups : 0;
    }
    const withRatio = data.artboards.map(ab => ({
        ab,
        ratio: pureInstanceRatio(ab.children)
    }));
    // Stable sort: catalogue artboards (ratio > 0.5) sink to the end; within each group,
    // original manifest order is preserved so normal artboard sequence is unchanged.
    withRatio.sort((a, b) => {
        const aCat = a.ratio > 0.5 ? 1 : 0;
        const bCat = b.ratio > 0.5 ? 1 : 0;
        return aCat - bCat;
    });
    const sortedArtboards = withRatio.map(x => x.ab);
    for (let i = 0; i < sortedArtboards.length; i++) {
        const artboard = sortedArtboards[i];
        // Activate the visual proxy ONLY for catalogue artboards (ratio > 0.5).
        // This prevents wrong-color substitutions on regular design artboards.
        g_allowProxy = pureInstanceRatio(artboard.children) > 0.5;
        sendProgress(`📐 [${i + 1}/${data.artboards.length}] Converting: "${artboard.name}"`);
        try {
            const frame = figma.createFrame();
            frame.name = artboard.name;
            frame.resize(Math.max(1, artboard.width), Math.max(1, artboard.height));
            frame.x = canvasX;
            frame.y = 0;
            frame.clipsContent = true;
            // Background color
            if (artboard.backgroundColor) {
                applyFill(frame, artboard.backgroundColor, imageCache);
            }
            else {
                frame.fills = [{ type: 'SOLID', color: { r: 1, g: 1, b: 1 } }];
            }
            page.appendChild(frame);
            // Build all children — subtract artboard's global canvas offset so
            // children land at artboard-local coordinates (0,0 = artboard top-left)
            if (artboard.children.length > 0) {
                await buildNodes(artboard.children, frame, componentMap, imageCache, artboard.artboardOffsetX, artboard.artboardOffsetY);
            }
            canvasX += artboard.width + ARTBOARD_GAP;
            sendProgress(`   ✅ "${artboard.name}" done (${artboard.width}×${artboard.height})`);
        }
        catch (err) {
            sendProgress(`   ❌ "${artboard.name}" failed: ${err}`);
        }
        figma.ui.postMessage({ type: 'artboard-progress', current: i + 1, total: data.artboards.length });
    }
    // Clean up: remove the components page if it ended up empty.
    // Cast needed: TS narrows g_componentsPage to null after the explicit reset at
    // the top of this function and doesn't track the assignment inside async calls.
    const compPage = g_componentsPage;
    if (compPage !== null && compPage.children.length === 0) {
        compPage.remove();
        g_componentsPage = null;
    }
    const componentCount = g_masterComponents.size;
    figma.ui.postMessage({ type: 'done', artboardCount: data.artboards.length });
    figma.notify(`✅ Converted ${data.artboards.length} artboard(s) from "${data.fileName}"` +
        (componentCount > 0 ? ` — ${componentCount} component(s) created` : ''));
}
// ============================================================
// Master Component Builder
// ============================================================
async function buildMasterComponents(resources, page, componentMap, imageCache) {
    var _a, _b, _c, _d, _e, _f;
    for (const node of resources) {
        if (((_b = (_a = node.meta) === null || _a === void 0 ? void 0 : _a.ux) === null || _b === void 0 ? void 0 : _b.isMasterSymbol) && node.meta.ux.symbolId) {
            const component = figma.createComponent();
            component.name = node.name || 'Component';
            component.fills = [];
            page.appendChild(component);
            const symChildren = getXDChildren(node);
            if (symChildren.length > 0) {
                await buildNodes(symChildren, component, componentMap, imageCache);
                // XD symbols store children in global canvas coordinates, so children
                // can be at large offsets (e.g. x=-1984, y=2896). Normalize so the
                // component's top-left aligns with its actual content.
                if (component.children.length > 0) {
                    let minX = Infinity, minY = Infinity;
                    for (const child of component.children) {
                        const cx = (_c = child.x) !== null && _c !== void 0 ? _c : 0;
                        const cy = (_d = child.y) !== null && _d !== void 0 ? _d : 0;
                        minX = Math.min(minX, cx);
                        minY = Math.min(minY, cy);
                    }
                    if (minX !== 0 || minY !== 0) {
                        for (const child of component.children) {
                            child.x -= minX;
                            child.y -= minY;
                        }
                    }
                }
                autoSizeContainer(component);
            }
            else {
                component.resize(100, 100);
            }
            componentMap.set(node.meta.ux.symbolId, component);
        }
        // Recurse into non-master groups looking for symbols
        const nodeChildren = getXDChildren(node);
        if (nodeChildren.length > 0 && !((_f = (_e = node.meta) === null || _e === void 0 ? void 0 : _e.ux) === null || _f === void 0 ? void 0 : _f.isMasterSymbol)) {
            await buildMasterComponents(nodeChildren, page, componentMap, imageCache);
        }
    }
}
// ============================================================
// Node Builder (recursive)
// ============================================================
async function buildNodes(nodes, parent, componentMap, imageCache, offsetX = 0, offsetY = 0) {
    var _a, _b, _c, _d, _e, _f, _g, _h;
    for (const xdNode of nodes) {
        // Skip hidden nodes
        if (xdNode.visible === false)
            continue;
        try {
            const figmaNode = await buildSingleNode(xdNode, componentMap, imageCache);
            if (figmaNode) {
                parent.appendChild(figmaNode);
                applyTransform(figmaNode, xdNode.transform, offsetX, offsetY);
                // XD "positioned" text stores tx/ty as the baseline anchor point, not top-left.
                // paragraphs[0].lines[0][0].x = offset from anchor to the first character's left edge
                //   (negative means text extends left of anchor, e.g. center-aligned text)
                // ty = y of the text baseline; Figma needs the top of the bounding box, so subtract
                //   the approximate ascender height (≈ 72% of font size, works for most fonts).
                if (figmaNode.type === 'TEXT' && ((_b = (_a = xdNode.text) === null || _a === void 0 ? void 0 : _a.frame) === null || _b === void 0 ? void 0 : _b.type) === 'positioned') {
                    const firstLine = (_f = (_e = (_d = (_c = xdNode.text.paragraphs) === null || _c === void 0 ? void 0 : _c[0]) === null || _d === void 0 ? void 0 : _d.lines) === null || _e === void 0 ? void 0 : _e[0]) === null || _f === void 0 ? void 0 : _f[0];
                    const lineX = (_g = firstLine === null || firstLine === void 0 ? void 0 : firstLine.x) !== null && _g !== void 0 ? _g : 0;
                    const fontSize = typeof figmaNode.fontSize === 'number'
                        ? figmaNode.fontSize
                        : 14;
                    if (lineX !== 0 && 'x' in figmaNode) {
                        figmaNode.x += lineX;
                    }
                    if ('y' in figmaNode) {
                        figmaNode.y -= Math.round(fontSize * 0.72);
                    }
                }
                // SVG path nodes: re-add the bBox origin that was subtracted when building the SVG.
                // estimatePathBBox now returns the true min coordinates (not clamped to 0), so the
                // path was translated to (0,0) in the SVG viewBox. We add bBox.x/bBox.y back here
                // so the frame lands at the correct visual position after applyTransform.
                const pathOffset = g_svgPathOffsets.get(figmaNode.id);
                if (pathOffset) {
                    if ('x' in figmaNode)
                        figmaNode.x += pathOffset.dx;
                    if ('y' in figmaNode)
                        figmaNode.y += pathOffset.dy;
                    g_svgPathOffsets.delete(figmaNode.id);
                }
                // If autoSizeContainer normalized this node's children to (0,0), it
                // recorded a shift. Add it to the node's position so the visual global
                // position is preserved despite the internal normalization.
                const shift = g_pendingShifts.get(figmaNode.id);
                if (shift) {
                    if ('x' in figmaNode)
                        figmaNode.x += shift.dx;
                    if ('y' in figmaNode)
                        figmaNode.y += shift.dy;
                    g_pendingShifts.delete(figmaNode.id);
                }
                // Apply opacity at node level
                if (((_h = xdNode.style) === null || _h === void 0 ? void 0 : _h.opacity) !== undefined && xdNode.style.opacity < 1) {
                    figmaNode.opacity = xdNode.style.opacity;
                }
            }
        }
        catch (err) {
            console.error(`[XD Converter] Failed building node "${xdNode.name || xdNode.type}": ${err}`);
        }
    }
}
/**
 * Find a visual stand-in for an unresolvable (external-library) component.
 * Tries progressively shorter dot-separated name prefixes until a match is found.
 * E.g. "button.default.large" → tries "button.default.large", "button.default", "button".
 * Returns undefined if no similar component has been built yet.
 */
function findVisualProxy(targetName) {
    if (!targetName)
        return undefined;
    const lower = targetName.toLowerCase();
    // Exact match first
    if (g_masterComponentsByName.has(lower))
        return g_masterComponentsByName.get(lower);
    // Progressively shorter prefix
    const parts = lower.split('.');
    for (let len = parts.length - 1; len >= 1; len--) {
        const prefix = parts.slice(0, len).join('.');
        // Try exact prefix key
        if (g_masterComponentsByName.has(prefix))
            return g_masterComponentsByName.get(prefix);
        // Try any key that starts with this prefix
        for (const [key, comp] of g_masterComponentsByName) {
            if (key.startsWith(prefix))
                return comp;
        }
    }
    return undefined;
}
async function buildSingleNode(xdNode, componentMap, imageCache) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r, _s, _t, _u, _v, _w, _x, _y, _z, _0;
    const nodeType = (_a = xdNode.type) !== null && _a !== void 0 ? _a : '';
    // ── Component Instance (always inline-expanded) ─────────
    // XD component instances (syncRef) are converted to proper Figma component
    // instances. Each unique XD master is built once as a Figma ComponentNode on
    // the hidden "⚙️ XD Components" page; every syncRef that references it gets
    // component.createInstance() so Figma treats them as linked instances.
    //
    // Resolution priority:
    //   1. syncRef's own override children → flat frame (instance with overrides)
    //   2. OLD format: master via meta.ux.symbolId → g_resourcesIndex → component instance
    //   3. NEW format: master via syncSourceGuid → g_syncMapIndex → component instance
    //   4. Return null if nothing can be resolved — no empty placeholder frames.
    if (nodeType === 'syncRef') {
        const symbolId = (_c = (_b = xdNode.meta) === null || _b === void 0 ? void 0 : _b.ux) === null || _c === void 0 ? void 0 : _c.symbolId;
        // OLD format: look up by symbolId
        let masterNode = symbolId ? g_resourcesIndex.get(symbolId) : undefined;
        // NEW format: look up by syncSourceGuid if old format didn't find a master
        const ssg = xdNode.syncSourceGuid;
        if (!masterNode && ssg) {
            masterNode = g_syncMapIndex.get(ssg);
        }
        // If the syncRef carries its own override children, render them as a flat
        // frame (XD inline overrides that differ from the master definition).
        const ownChildren = getXDChildren(xdNode);
        if (ownChildren.length > 0) {
            const frame = figma.createFrame();
            frame.name = xdNode.name || (masterNode ? masterNode.name : undefined) || 'Component';
            frame.fills = [];
            frame.clipsContent = false;
            await buildNodes(ownChildren, frame, componentMap, imageCache, 0, 0);
            if (frame.children.length > 0) {
                autoSizeContainer(frame);
            }
            else {
                frame.remove();
                return null;
            }
            return frame;
        }
        if (masterNode) {
            // Use the master's unique node id as the cache key (confirmed globally unique).
            const masterKey = (_g = (_d = masterNode.id) !== null && _d !== void 0 ? _d : (_f = (_e = masterNode.meta) === null || _e === void 0 ? void 0 : _e.ux) === null || _f === void 0 ? void 0 : _f.symbolId) !== null && _g !== void 0 ? _g : ((_h = masterNode.name) !== null && _h !== void 0 ? _h : '');
            // Cycle guard: if we're already building this master, bail to prevent infinite recursion.
            if (masterKey && g_resolvingSymbols.has(masterKey)) {
                return null;
            }
            // Get or lazily create the Figma ComponentNode for this XD master.
            let component = masterKey ? g_masterComponents.get(masterKey) : undefined;
            if (!component) {
                if (masterKey)
                    g_resolvingSymbols.add(masterKey);
                // Ensure the components page exists.
                if (!g_componentsPage) {
                    g_componentsPage = figma.createPage();
                    g_componentsPage.name = '⚙️ XD Components';
                }
                const masterChildren = getXDChildren(masterNode);
                if (masterChildren.length > 0) {
                    component = figma.createComponent();
                    component.name = masterNode.name || 'Component';
                    component.fills = [];
                    g_componentsPage.appendChild(component);
                    // Master children are always parent-relative (depth-2+), so offset must be 0,0.
                    // The master node itself may be at a large global canvas coordinate (e.g. tx=-16596)
                    // but its children's transforms are relative to the master's own origin — not global.
                    // Using masterTx/masterTy as offset would incorrectly add +16596px to every child.
                    await buildNodes(masterChildren, component, componentMap, imageCache, 0, 0);
                    if (component.children.length > 0) {
                        autoSizeContainer(component);
                    }
                    else {
                        component.remove();
                        component = undefined;
                    }
                }
                if (masterKey)
                    g_resolvingSymbols.delete(masterKey);
                if (component && masterKey) {
                    g_masterComponents.set(masterKey, component);
                    g_masterComponentsByName.set((component.name || '').toLowerCase(), component);
                }
            }
            if (component) {
                const instance = component.createInstance();
                instance.name = xdNode.name || masterNode.name || 'Component';
                return instance;
            }
            return null;
        }
        // No own children and no resolvable master — visual data lives in an external
        // published XD component library, not in this .xd file. Skip it.
        return null;
    }
    // ── Shape ───────────────────────────────────────────────
    if (nodeType === 'shape') {
        return buildShapeNode(xdNode, imageCache);
    }
    // ── Text ────────────────────────────────────────────────
    if (nodeType === 'text') {
        return buildTextNode(xdNode);
    }
    // ── Group / Scrollable ──────────────────────────────────
    if (nodeType === 'group' || nodeType === 'scrollableGroup') {
        // For plain groups: if all children are syncRefs and the group has a symbolId that resolves
        // to a leaf master in another artboard (e.g. Buttons/Modals), treat this group as a
        // component instance rather than rendering its unresolvable internal structure.
        // This recovers button.default.medium (→ Buttons), button.primary.medium (→ Modals), etc.
        if (nodeType === 'group') {
            const groupSymbolId = (_k = (_j = xdNode.meta) === null || _j === void 0 ? void 0 : _j.ux) === null || _k === void 0 ? void 0 : _k.symbolId;
            if (groupSymbolId) {
                const groupKids = getXDChildren(xdNode);
                const isPureSyncRef = groupKids.length > 0 && groupKids.every(c => c.type === 'syncRef');
                if (isPureSyncRef) {
                    const masterNode = g_resourcesIndex.get(groupSymbolId);
                    if (masterNode && masterNode !== xdNode) {
                        const masterKids = getXDChildren(masterNode);
                        // Always attempt to build — buildNodes handles nested syncRefs recursively.
                        // Even if the master has only syncRef children at depth 1, those syncRefs
                        // may resolve to leaf content (shapes/text) at depth 2+.
                        // The component.children.length guard below handles the truly-empty case.
                        const masterKey = (_p = (_l = masterNode.id) !== null && _l !== void 0 ? _l : (_o = (_m = masterNode.meta) === null || _m === void 0 ? void 0 : _m.ux) === null || _o === void 0 ? void 0 : _o.symbolId) !== null && _p !== void 0 ? _p : ((_q = masterNode.name) !== null && _q !== void 0 ? _q : '');
                        if (!masterKey || !g_resolvingSymbols.has(masterKey)) {
                            let component = masterKey ? g_masterComponents.get(masterKey) : undefined;
                            if (!component) {
                                if (masterKey)
                                    g_resolvingSymbols.add(masterKey);
                                if (!g_componentsPage) {
                                    g_componentsPage = figma.createPage();
                                    g_componentsPage.name = '⚙️ XD Components';
                                }
                                component = figma.createComponent();
                                component.name = masterNode.name || 'Component';
                                component.fills = [];
                                g_componentsPage.appendChild(component);
                                await buildNodes(masterKids, component, componentMap, imageCache, 0, 0);
                                if (component.children.length > 0) {
                                    autoSizeContainer(component);
                                }
                                else {
                                    component.remove();
                                    component = undefined;
                                }
                                if (masterKey)
                                    g_resolvingSymbols.delete(masterKey);
                                if (component && masterKey) {
                                    g_masterComponents.set(masterKey, component);
                                    g_masterComponentsByName.set((component.name || '').toLowerCase(), component);
                                }
                            }
                            if (component) {
                                const instance = component.createInstance();
                                instance.name = xdNode.name || masterNode.name || 'Component';
                                return instance;
                            }
                            // Component built empty — visual data is in the external XD library.
                            // Use the cross-artboard master's real name (e.g. "form.text.area") so the
                            // placeholder label is meaningful instead of showing "Component 1".
                            if (masterNode.name && masterNode.name !== xdNode.name) {
                                xdNode.name = masterNode.name;
                            }
                            // Ensure the node has usable dimensions so buildGroupNode shows a visible
                            // placeholder instead of an invisible 1×1 frame. Fall back to the master
                            // node's recorded size if the instance doesn't carry its own.
                            if (!xdNode.meta)
                                xdNode.meta = {};
                            const xdMeta = xdNode.meta;
                            if (!xdMeta.ux)
                                xdMeta.ux = {};
                            const ux = xdMeta.ux;
                            if (!ux.width && ((_s = (_r = masterNode.meta) === null || _r === void 0 ? void 0 : _r.ux) === null || _s === void 0 ? void 0 : _s.width))
                                ux.width = masterNode.meta.ux.width;
                            if (!ux.height && ((_u = (_t = masterNode.meta) === null || _t === void 0 ? void 0 : _t.ux) === null || _u === void 0 ? void 0 : _u.height))
                                ux.height = masterNode.meta.ux.height;
                            // Visual proxy: only active while converting the MC artboard (g_allowProxy = true).
                            // Finds a similar already-built component by name-prefix match.
                            // E.g. "button.default.large" → "button.default.medium" → create instance, resize.
                            const proxyComp = g_allowProxy ? findVisualProxy(xdNode.name || '') : undefined;
                            if (proxyComp) {
                                const proxyInstance = proxyComp.createInstance();
                                proxyInstance.name = xdNode.name || 'Component';
                                const uxW = ((_x = (_w = (_v = xdNode.meta) === null || _v === void 0 ? void 0 : _v.ux) === null || _w === void 0 ? void 0 : _w.width) !== null && _x !== void 0 ? _x : 0);
                                const uxH = ((_0 = (_z = (_y = xdNode.meta) === null || _y === void 0 ? void 0 : _y.ux) === null || _z === void 0 ? void 0 : _z.height) !== null && _0 !== void 0 ? _0 : 0);
                                if (uxW > 0 && uxH > 0) {
                                    try {
                                        proxyInstance.resize(uxW, uxH);
                                    }
                                    catch (_) { /* size unavailable */ }
                                }
                                return proxyInstance;
                            }
                        }
                    }
                }
            }
        }
        return buildGroupNode(xdNode, componentMap, imageCache);
    }
    // ── Unknown with children → treat as group ──────────────
    if (getXDChildren(xdNode).length > 0) {
        return buildGroupNode(xdNode, componentMap, imageCache);
    }
    // Unknown leaf node — skip
    return null;
}
// ============================================================
// Shape Builder
// ============================================================
function buildShapeNode(xdNode, imageCache) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r, _s, _t, _u, _v, _w;
    const shape = xdNode.shape;
    if (!shape) {
        // No shape data — create a placeholder
        return createPlaceholderFrame(xdNode, 10, 10);
    }
    let figmaNode = null;
    // ── Rectangle ──
    if (shape.type === 'rect') {
        const rect = figma.createRectangle();
        rect.name = xdNode.name || 'Rectangle';
        rect.resize(Math.max(1, shape.width), Math.max(1, shape.height));
        // Corner radius — XD uses [topLeft, topRight, bottomRight, bottomLeft]
        if (shape.r) {
            if (shape.r.length >= 4) {
                try {
                    rect.topLeftRadius = (_a = shape.r[0]) !== null && _a !== void 0 ? _a : 0;
                    rect.topRightRadius = (_b = shape.r[1]) !== null && _b !== void 0 ? _b : 0;
                    rect.bottomRightRadius = (_c = shape.r[2]) !== null && _c !== void 0 ? _c : 0;
                    rect.bottomLeftRadius = (_d = shape.r[3]) !== null && _d !== void 0 ? _d : 0;
                }
                catch (_x) {
                    rect.cornerRadius = (_e = shape.r[0]) !== null && _e !== void 0 ? _e : 0;
                }
            }
            else if (shape.r.length > 0) {
                rect.cornerRadius = (_f = shape.r[0]) !== null && _f !== void 0 ? _f : 0;
            }
        }
        figmaNode = rect;
    }
    // ── Ellipse ──
    else if (shape.type === 'ellipse') {
        const ellipse = figma.createEllipse();
        ellipse.name = xdNode.name || 'Ellipse';
        const w = Math.max(1, shape.rx * 2);
        const h = Math.max(1, shape.ry * 2);
        ellipse.resize(w, h);
        figmaNode = ellipse;
    }
    // ── Line ──
    else if (shape.type === 'line') {
        const line = figma.createLine();
        line.name = xdNode.name || 'Line';
        const dx = shape.x2 - shape.x1;
        const dy = shape.y2 - shape.y1;
        const length = Math.max(1, Math.sqrt(dx * dx + dy * dy));
        line.resize(length, 0);
        // Rotation is handled by the transform
        figmaNode = line;
    }
    // ── Path ──
    else if (shape.type === 'path' && shape.path) {
        try {
            const bBox = estimatePathBBox(shape.path);
            const svgW = Math.max(1, bBox.width);
            const svgH = Math.max(1, bBox.height);
            // Embed fill + stroke directly in the <path> element.
            // createNodeFromSvg wraps the path in a FRAME with an inner VECTOR child.
            // If we call applyStyleToNode on the outer FRAME, Figma draws a filled/stroked
            // RECTANGLE box around the shape (bad for circles, icons, irregular paths).
            // Instead: keep the outer FRAME fully transparent and put all visuals on the VECTOR.
            // XD stores color values as 0-255 integers (not 0-1).
            // Do NOT multiply by 255 — just round to integer for the SVG rgb() function.
            let fillAttr = 'none';
            const fill = (_g = xdNode.style) === null || _g === void 0 ? void 0 : _g.fill;
            if ((fill === null || fill === void 0 ? void 0 : fill.type) === 'solid' && fill.color) {
                const c = fill.color.value;
                const r = Math.round((_h = c.r) !== null && _h !== void 0 ? _h : 0);
                const g = Math.round((_j = c.g) !== null && _j !== void 0 ? _j : 0);
                const b = Math.round((_k = c.b) !== null && _k !== void 0 ? _k : 0);
                const a = (_m = (_l = fill.color.alpha) !== null && _l !== void 0 ? _l : c.a) !== null && _m !== void 0 ? _m : 1;
                fillAttr = a < 1 ? `rgba(${r},${g},${b},${a})` : `rgb(${r},${g},${b})`;
            }
            let strokeAttrs = '';
            const stroke = (_o = xdNode.style) === null || _o === void 0 ? void 0 : _o.stroke;
            if (((_p = stroke === null || stroke === void 0 ? void 0 : stroke.color) === null || _p === void 0 ? void 0 : _p.value) && stroke.type !== 'none') {
                const sc = stroke.color.value;
                const sr = Math.round((_q = sc.r) !== null && _q !== void 0 ? _q : 0);
                const sg = Math.round((_r = sc.g) !== null && _r !== void 0 ? _r : 0);
                const sb = Math.round((_s = sc.b) !== null && _s !== void 0 ? _s : 0);
                const sa = (_u = (_t = stroke.color.alpha) !== null && _t !== void 0 ? _t : sc.a) !== null && _u !== void 0 ? _u : 1;
                const sColor = sa < 1 ? `rgba(${sr},${sg},${sb},${sa})` : `rgb(${sr},${sg},${sb})`;
                const sWidth = (_v = stroke.width) !== null && _v !== void 0 ? _v : 1;
                strokeAttrs = ` stroke="${sColor}" stroke-width="${sWidth}"`;
            }
            // Translate the path to origin (0,0) in the SVG so the frame is correctly sized.
            // We'll re-add the bBox offset to the frame's position after applyTransform.
            const svgString = `<svg xmlns="http://www.w3.org/2000/svg" width="${svgW}" height="${svgH}" viewBox="0 0 ${svgW} ${svgH}"><path d="${shape.path}" fill="${fillAttr}"${strokeAttrs} transform="translate(${-bBox.x},${-bBox.y})"/></svg>`;
            const svgNode = figma.createNodeFromSvg(svgString);
            svgNode.name = xdNode.name || 'Path';
            // Clear any default fills/strokes Figma placed on the outer FRAME wrapper —
            // all visual properties are embedded in the SVG path above.
            svgNode.fills = [];
            svgNode.strokes = [];
            // Store bBox origin so buildNodes can offset the frame position.
            if (bBox.x !== 0 || bBox.y !== 0) {
                g_svgPathOffsets.set(svgNode.id, { dx: bBox.x, dy: bBox.y });
            }
            // Apply only effects (shadows/blur) and blend mode — NOT fill/stroke (already in SVG).
            if (xdNode.style)
                applyEffects(svgNode, xdNode.style);
            if ((_w = xdNode.style) === null || _w === void 0 ? void 0 : _w.blendMode)
                applyBlendMode(svgNode, xdNode.style.blendMode);
            return svgNode;
        }
        catch (_y) {
            // SVG path failed — create a placeholder
            return createPlaceholderFrame(xdNode, 20, 20);
        }
    }
    if (figmaNode) {
        // Clear Figma's default gray fill — XD shapes with no fill should be transparent
        figmaNode.fills = [];
        applyStyleToNode(figmaNode, xdNode.style, imageCache);
    }
    return figmaNode;
}
// ============================================================
// Text Builder
// ============================================================
async function buildTextNode(xdNode) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r, _s;
    const textData = xdNode.text;
    if (!(textData === null || textData === void 0 ? void 0 : textData.rawText))
        return null;
    // XD stores the primary font at node.style.font (family, style, size).
    // The text.paragraphs[].lines[] arrays are glyph layout positions only —
    // they do NOT carry font family/style/size data.
    const nodeFont = (_a = xdNode.style) === null || _a === void 0 ? void 0 : _a.font;
    const rawFamily = (_b = nodeFont === null || nodeFont === void 0 ? void 0 : nodeFont.family) !== null && _b !== void 0 ? _b : 'Inter';
    const rawStyle = normalizeFontStyle((_c = nodeFont === null || nodeFont === void 0 ? void 0 : nodeFont.style) !== null && _c !== void 0 ? _c : 'Regular');
    const fontSize = (_d = nodeFont === null || nodeFont === void 0 ? void 0 : nodeFont.size) !== null && _d !== void 0 ? _d : 12;
    // resolveFont: checks user mapping → font cache → closest style → Inter fallback
    const { family, style } = await resolveFont(rawFamily, rawStyle, sendProgress);
    // Ensure Inter is always available as the last-resort fallback
    try {
        await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
    }
    catch ( /* ignore */_t) { /* ignore */ }
    // Load the resolved font (should succeed since resolveFont confirmed it exists)
    try {
        await figma.loadFontAsync({ family, style });
    }
    catch (_u) {
        // Shouldn't happen — resolveFont guarantees availability — but be safe
    }
    const textNode = figma.createText();
    textNode.name = xdNode.name || 'Text';
    textNode.characters = textData.rawText;
    // Apply font and size across the whole text node
    try {
        textNode.fontName = { family, style };
    }
    catch (_v) {
        try {
            textNode.fontName = { family: 'Inter', style: 'Regular' };
        }
        catch ( /* ignore */_w) { /* ignore */ }
    }
    try {
        textNode.fontSize = fontSize;
    }
    catch ( /* ignore */_x) { /* ignore */ }
    // Apply text color from node-level fill
    if (((_f = (_e = xdNode.style) === null || _e === void 0 ? void 0 : _e.fill) === null || _f === void 0 ? void 0 : _f.type) === 'solid') {
        const fill = xdNode.style.fill;
        const c = (_g = fill.color) === null || _g === void 0 ? void 0 : _g.value;
        if (c) {
            try {
                textNode.fills = [{
                        type: 'SOLID',
                        color: { r: clamp(((_h = c.r) !== null && _h !== void 0 ? _h : 0) / 255), g: clamp(((_j = c.g) !== null && _j !== void 0 ? _j : 0) / 255), b: clamp(((_k = c.b) !== null && _k !== void 0 ? _k : 0) / 255) },
                        opacity: (_m = (_l = fill.color) === null || _l === void 0 ? void 0 : _l.alpha) !== null && _m !== void 0 ? _m : 1
                    }];
            }
            catch ( /* ignore */_y) { /* ignore */ }
        }
    }
    // Paragraph alignment
    for (const para of (_o = textData.paragraphs) !== null && _o !== void 0 ? _o : []) {
        if (para.align) {
            const alignMap = {
                left: 'LEFT', center: 'CENTER', right: 'RIGHT', justify: 'JUSTIFIED'
            };
            const figmaAlign = alignMap[para.align.toLowerCase()];
            if (figmaAlign) {
                try {
                    textNode.textAlignHorizontal = figmaAlign;
                }
                catch ( /* ignore */_z) { /* ignore */ }
            }
        }
    }
    // Text frame sizing
    const frameType = (_p = textData.frame) === null || _p === void 0 ? void 0 : _p.type;
    if (frameType === 'area' && ((_q = textData.frame) === null || _q === void 0 ? void 0 : _q.width) && ((_r = textData.frame) === null || _r === void 0 ? void 0 : _r.height)) {
        textNode.textAutoResize = 'NONE';
        textNode.resize(textData.frame.width, textData.frame.height);
    }
    else if (frameType === 'autoHeight' && ((_s = textData.frame) === null || _s === void 0 ? void 0 : _s.width)) {
        textNode.textAutoResize = 'HEIGHT';
        textNode.resize(textData.frame.width, textNode.height);
    }
    else {
        textNode.textAutoResize = 'WIDTH_AND_HEIGHT';
    }
    return textNode;
}
// ============================================================
// Group / Frame Builder
// ============================================================
async function buildGroupNode(xdNode, componentMap, imageCache) {
    var _a, _b, _c, _d, _e, _f;
    const frame = figma.createFrame();
    frame.name = xdNode.name || 'Group';
    frame.fills = [];
    frame.clipsContent = xdNode.type === 'scrollableGroup';
    const groupChildren = getXDChildren(xdNode);
    if (groupChildren.length > 0) {
        // XD group children store transforms in parent-relative coordinates
        // (relative to the group's own origin). Only depth-1 artboard children
        // use global canvas coords (handled by artboardOffsetX at artboard level).
        await buildNodes(groupChildren, frame, componentMap, imageCache, 0, 0);
    }
    // Auto-size frame to contain its children
    if (frame.children.length > 0) {
        autoSizeContainer(frame);
    }
    else {
        // No children rendered — component's visual data may live in an external XD library.
        // Use meta.ux.width/height (XD always stores these) to preserve the correct size,
        // then add a placeholder fill + name label so the artboard layout is visible.
        const uxW = ((_c = (_b = (_a = xdNode.meta) === null || _a === void 0 ? void 0 : _a.ux) === null || _b === void 0 ? void 0 : _b.width) !== null && _c !== void 0 ? _c : 0);
        const uxH = ((_f = (_e = (_d = xdNode.meta) === null || _d === void 0 ? void 0 : _d.ux) === null || _e === void 0 ? void 0 : _e.height) !== null && _f !== void 0 ? _f : 0);
        if (uxW > 0 && uxH > 0) {
            const w = Math.max(1, uxW);
            const h = Math.max(1, uxH);
            frame.resize(w, h);
            frame.fills = [{ type: 'SOLID', color: { r: 0.88, g: 0.92, b: 1 }, opacity: 0.7 }];
            frame.name = `⚠️ ${xdNode.name || 'Component'} (external library)`;
            // Add a text label INSIDE the placeholder so the component name is visible in Figma.
            try {
                await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
                const label = figma.createText();
                label.fontName = { family: 'Inter', style: 'Regular' };
                label.fontSize = Math.max(9, Math.min(12, Math.floor(h * 0.22)));
                label.characters = xdNode.name || 'Component';
                label.fills = [{ type: 'SOLID', color: { r: 0.1, g: 0.3, b: 0.7 } }];
                label.textAutoResize = 'WIDTH_AND_HEIGHT';
                frame.appendChild(label);
                // Center the label inside the frame
                label.x = Math.max(4, (w - label.width) / 2);
                label.y = Math.max(4, (h - label.height) / 2);
            }
            catch (_) { /* font load failure — skip label */ }
        }
        else {
            frame.resize(1, 1);
        }
    }
    // Apply fill/stroke/effect/blend mode on the group frame itself
    applyStyleToNode(frame, xdNode.style, imageCache);
    return frame;
}
// ============================================================
// Style Application
// ============================================================
function applyStyleToNode(node, style, imageCache) {
    if (!style)
        return;
    const geomNode = node;
    if (style.fill && 'fills' in geomNode) {
        applyFill(geomNode, style.fill, imageCache);
    }
    applyStroke(geomNode, style);
    applyEffects(geomNode, style);
    if (style.blendMode) {
        applyBlendMode(node, style.blendMode);
    }
}
function applyFill(node, fill, imageCache) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k;
    if (!fill)
        return;
    if (fill.type === 'solid') {
        const c = (_a = fill.color) === null || _a === void 0 ? void 0 : _a.value;
        if (!c)
            return;
        node.fills = [{
                type: 'SOLID',
                color: { r: clamp(c.r / 255), g: clamp(c.g / 255), b: clamp(c.b / 255) },
                opacity: (_d = (_c = (_b = fill.color) === null || _b === void 0 ? void 0 : _b.alpha) !== null && _c !== void 0 ? _c : c.a) !== null && _d !== void 0 ? _d : 1
            }];
    }
    else if (fill.type === 'linear') {
        const { x1, y1, x2, y2, stops } = fill.gradient;
        // Figma gradientTransform is a 2×3 matrix [[cos, -sin, tx], [sin, cos, ty]]
        // mapping from the gradient's local coord to the node's bounding box (0→1)
        const dx = x2 - x1;
        const dy = y2 - y1;
        node.fills = [{
                type: 'GRADIENT_LINEAR',
                gradientTransform: [
                    [dx, -dy, x1],
                    [dy, dx, y1]
                ],
                gradientStops: stops.map(s => ({
                    position: s.position,
                    color: xdColorToFigma(s.color)
                }))
            }];
    }
    else if (fill.type === 'radial') {
        const { cx, cy, r, stops } = fill.gradient;
        node.fills = [{
                type: 'GRADIENT_RADIAL',
                gradientTransform: [
                    [r, 0, cx - r / 2],
                    [0, r, cy - r / 2]
                ],
                gradientStops: stops.map(s => ({
                    position: s.position,
                    color: xdColorToFigma(s.color)
                }))
            }];
    }
    else if (fill.type === 'pattern') {
        const uid = (_g = (_f = (_e = fill.meta) === null || _e === void 0 ? void 0 : _e.ux) === null || _f === void 0 ? void 0 : _f.uid) !== null && _g !== void 0 ? _g : (_k = (_j = (_h = fill.pattern) === null || _h === void 0 ? void 0 : _h.meta) === null || _j === void 0 ? void 0 : _j.ux) === null || _k === void 0 ? void 0 : _k.uid;
        if (uid && imageCache.has(uid)) {
            node.fills = [{
                    type: 'IMAGE',
                    imageHash: imageCache.get(uid).hash,
                    scaleMode: 'FILL'
                }];
        }
    }
}
function applyStroke(node, style) {
    var _a, _b, _c, _d, _e, _f, _g;
    if (!style.stroke)
        return;
    if (style.stroke.type === 'none')
        return; // XD disabled stroke — object present but inactive
    const geomNode = node;
    if (!('strokes' in geomNode))
        return;
    const stroke = style.stroke;
    const c = (_a = stroke.color) === null || _a === void 0 ? void 0 : _a.value;
    if (!c)
        return;
    geomNode.strokes = [{
            type: 'SOLID',
            color: { r: clamp(c.r / 255), g: clamp(c.g / 255), b: clamp(c.b / 255) },
            opacity: (_d = (_c = (_b = stroke.color) === null || _b === void 0 ? void 0 : _b.alpha) !== null && _c !== void 0 ? _c : c.a) !== null && _d !== void 0 ? _d : 1
        }];
    const n = node;
    n.strokeWeight = (_e = stroke.width) !== null && _e !== void 0 ? _e : 1;
    const alignMap = {
        inside: 'INSIDE', outside: 'OUTSIDE', center: 'CENTER'
    };
    n.strokeAlign = (_g = alignMap[(_f = stroke.align) !== null && _f !== void 0 ? _f : 'inside']) !== null && _g !== void 0 ? _g : 'INSIDE';
}
function applyEffects(node, style) {
    var _a, _b, _c, _d, _e, _f, _g, _h, _j, _k, _l, _m, _o, _p, _q, _r, _s, _t;
    if (!((_a = style.filters) === null || _a === void 0 ? void 0 : _a.length))
        return;
    const n = node;
    if (!('effects' in node))
        return;
    const effects = [];
    for (const filter of style.filters) {
        if (!filter.visible && filter.visible !== undefined)
            continue;
        if (filter.type === 'dropShadow' && filter.params) {
            const sc = (_b = filter.params.color) === null || _b === void 0 ? void 0 : _b.value;
            effects.push({
                type: 'DROP_SHADOW',
                color: sc
                    ? { r: clamp(sc.r / 255), g: clamp(sc.g / 255), b: clamp(sc.b / 255), a: (_e = (_d = (_c = filter.params.color) === null || _c === void 0 ? void 0 : _c.alpha) !== null && _d !== void 0 ? _d : sc.a) !== null && _e !== void 0 ? _e : 0.25 }
                    : { r: 0, g: 0, b: 0, a: 0.25 },
                offset: { x: (_f = filter.params.dx) !== null && _f !== void 0 ? _f : 0, y: (_g = filter.params.dy) !== null && _g !== void 0 ? _g : 4 },
                radius: (_h = filter.params.r) !== null && _h !== void 0 ? _h : 4,
                spread: (_j = filter.params.spread) !== null && _j !== void 0 ? _j : 0,
                visible: true,
                blendMode: 'NORMAL'
            });
        }
        else if (filter.type === 'innerShadow' && filter.params) {
            const sc = (_k = filter.params.color) === null || _k === void 0 ? void 0 : _k.value;
            effects.push({
                type: 'INNER_SHADOW',
                color: sc
                    ? { r: clamp(sc.r / 255), g: clamp(sc.g / 255), b: clamp(sc.b / 255), a: (_o = (_m = (_l = filter.params.color) === null || _l === void 0 ? void 0 : _l.alpha) !== null && _m !== void 0 ? _m : sc.a) !== null && _o !== void 0 ? _o : 0.25 }
                    : { r: 0, g: 0, b: 0, a: 0.25 },
                offset: { x: (_p = filter.params.dx) !== null && _p !== void 0 ? _p : 0, y: (_q = filter.params.dy) !== null && _q !== void 0 ? _q : 4 },
                radius: (_r = filter.params.r) !== null && _r !== void 0 ? _r : 4,
                spread: (_s = filter.params.spread) !== null && _s !== void 0 ? _s : 0,
                visible: true,
                blendMode: 'NORMAL'
            });
        }
        else if (filter.type === 'blur' && filter.params) {
            effects.push({
                type: 'LAYER_BLUR',
                blurType: 'NORMAL',
                radius: (_t = filter.params.r) !== null && _t !== void 0 ? _t : 4,
                visible: true
            });
        }
    }
    if (effects.length > 0)
        n.effects = effects;
}
function applyBlendMode(node, xdBlendMode) {
    const map = {
        normal: 'NORMAL', multiply: 'MULTIPLY', screen: 'SCREEN',
        overlay: 'OVERLAY', darken: 'DARKEN', lighten: 'LIGHTEN',
        colorDodge: 'COLOR_DODGE', colorBurn: 'COLOR_BURN',
        hardLight: 'HARD_LIGHT', softLight: 'SOFT_LIGHT',
        difference: 'DIFFERENCE', exclusion: 'EXCLUSION',
        hue: 'HUE', saturation: 'SATURATION', color: 'COLOR', luminosity: 'LUMINOSITY',
    };
    const figmaBlend = map[xdBlendMode];
    if (figmaBlend && 'blendMode' in node) {
        try {
            node.blendMode = figmaBlend;
        }
        catch ( /* ignore */_a) { /* ignore */ }
    }
}
// ============================================================
// Transform Application
// ============================================================
function applyTransform(node, transform, offsetX = 0, offsetY = 0) {
    var _a, _b, _c, _d;
    if (!transform)
        return;
    if ('x' in node)
        node.x = ((_a = transform.tx) !== null && _a !== void 0 ? _a : 0) - offsetX;
    if ('y' in node)
        node.y = ((_b = transform.ty) !== null && _b !== void 0 ? _b : 0) - offsetY;
    // Decompose rotation from affine matrix
    const a = (_c = transform.a) !== null && _c !== void 0 ? _c : 1;
    const b = (_d = transform.b) !== null && _d !== void 0 ? _d : 0;
    if (Math.abs(b) > 0.001 || Math.abs(a - 1) > 0.001) {
        const rotation = Math.atan2(b, a) * (180 / Math.PI);
        if (Math.abs(rotation) > 0.01 && 'rotation' in node) {
            try {
                node.rotation = -rotation;
            }
            catch ( /* some nodes don't support rotation */_e) { /* some nodes don't support rotation */ }
        }
    }
}
// ============================================================
// Utilities
// ============================================================
function autoSizeContainer(container) {
    if (container.children.length === 0)
        return;
    // Collect child bounding boxes
    const boxes = container.children.map(child => {
        var _a, _b;
        const cx = (_a = child.x) !== null && _a !== void 0 ? _a : 0;
        const cy = (_b = child.y) !== null && _b !== void 0 ? _b : 0;
        return { x: cx, y: cy, r: cx + child.width, b: cy + child.height };
    });
    // Outlier detection: compute the "core" bounding box using only children
    // whose centers are within a reasonable distance from each other.
    // XD sometimes places content at extreme canvas offsets (e.g. x=15013) as a
    // layout artifact. These inflate the component to 15000+px and must be excluded.
    // Strategy: if any child's center is more than 2× the spread of the majority,
    // treat it as an outlier and exclude it from sizing (but keep it in the tree).
    let minX, minY, maxX, maxY;
    if (boxes.length === 1) {
        minX = boxes[0].x;
        minY = boxes[0].y;
        maxX = boxes[0].r;
        maxY = boxes[0].b;
    }
    else {
        // Sort centers to find the median spread
        const centersX = boxes.map(b => (b.x + b.r) / 2).sort((a, b) => a - b);
        const centersY = boxes.map(b => (b.y + b.b) / 2).sort((a, b) => a - b);
        const medCX = centersX[Math.floor(centersX.length / 2)];
        const medCY = centersY[Math.floor(centersY.length / 2)];
        // Maximum allowed distance from median: 3000px (handles very large real components
        // but excludes off-screen artifacts that are typically 10 000–30 000px away)
        const MAX_DIST = 3000;
        const core = boxes.filter(b => {
            const cx = (b.x + b.r) / 2;
            const cy = (b.y + b.b) / 2;
            return Math.abs(cx - medCX) <= MAX_DIST && Math.abs(cy - medCY) <= MAX_DIST;
        });
        const active = core.length > 0 ? core : boxes; // fall back to all if everything's far
        minX = Math.min(...active.map(b => b.x));
        minY = Math.min(...active.map(b => b.y));
        maxX = Math.max(...active.map(b => b.r));
        maxY = Math.max(...active.map(b => b.b));
    }
    // Normalize all children to (0,0) origin so the container is exactly the
    // size of its content with no dead space. Record the normalization shift so
    // buildNodes can adjust the container's own position to compensate — keeping
    // the visual global position unchanged.
    if (minX !== 0 || minY !== 0) {
        for (const child of container.children) {
            child.x -= minX;
            child.y -= minY;
        }
        g_pendingShifts.set(container.id, { dx: minX, dy: minY });
    }
    container.resize(Math.max(1, maxX - minX), Math.max(1, maxY - minY));
}
function createPlaceholderFrame(xdNode, w, h) {
    const frame = figma.createFrame();
    frame.name = `⚠️ ${xdNode.name || xdNode.type || 'Unknown'}`;
    frame.resize(Math.max(1, w), Math.max(1, h));
    frame.fills = [{ type: 'SOLID', color: { r: 1, g: 0.8, b: 0 }, opacity: 0.2 }];
    return frame;
}
function xdColorToFigma(xdColor) {
    var _a, _b, _c, _d, _e;
    const v = xdColor.value;
    return {
        r: clamp(((_a = v.r) !== null && _a !== void 0 ? _a : 0) / 255),
        g: clamp(((_b = v.g) !== null && _b !== void 0 ? _b : 0) / 255),
        b: clamp(((_c = v.b) !== null && _c !== void 0 ? _c : 0) / 255),
        a: (_e = (_d = xdColor.alpha) !== null && _d !== void 0 ? _d : v.a) !== null && _e !== void 0 ? _e : 1
    };
}
function normalizeFontStyle(style) {
    var _a;
    const map = {
        'regular': 'Regular',
        'bold': 'Bold',
        'italic': 'Italic',
        'bold italic': 'Bold Italic',
        'italic bold': 'Bold Italic',
        'light': 'Light',
        'light italic': 'Light Italic',
        'italic light': 'Light Italic',
        'medium': 'Medium',
        'medium italic': 'Medium Italic',
        'semibold': 'SemiBold',
        'semi-bold': 'SemiBold',
        'semi bold': 'SemiBold',
        'thin': 'Thin',
        'thin italic': 'Thin Italic',
        'black': 'Black',
        'extrabold': 'ExtraBold',
        'extra bold': 'ExtraBold',
    };
    return (_a = map[style.toLowerCase()]) !== null && _a !== void 0 ? _a : style;
}
function clamp(v) {
    return Math.max(0, Math.min(1, v));
}
/**
 * Estimate the bounding box of an SVG path string.
 * Parses SVG path commands properly so negative coordinates (e.g. text glyph
 * outlines that extend above the baseline) are handled correctly.
 */
function estimatePathBBox(pathData) {
    const xs = [];
    const ys = [];
    // Tokenise: split on command letters and numeric values (including negatives/exponents)
    const toks = pathData
        .replace(/,/g, ' ')
        .replace(/([MmLlHhVvCcSsQqTtAaZz])/g, ' $1 ')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    let ti = 0;
    let cx = 0, cy = 0;
    const next = () => {
        var _a;
        // Skip any stray command letters that sneak in
        while (ti < toks.length && /^[A-Za-z]$/.test(toks[ti]))
            ti++;
        const v = parseFloat((_a = toks[ti++]) !== null && _a !== void 0 ? _a : '0');
        return isNaN(v) ? 0 : v;
    };
    const rec = (x, y) => { xs.push(x); ys.push(y); };
    while (ti < toks.length) {
        const tok = toks[ti];
        if (!/^[A-Za-z]$/.test(tok)) {
            ti++;
            continue;
        }
        const cmd = tok;
        ti++;
        switch (cmd) {
            case 'M':
                cx = next();
                cy = next();
                rec(cx, cy);
                break;
            case 'm':
                cx += next();
                cy += next();
                rec(cx, cy);
                break;
            case 'L':
                cx = next();
                cy = next();
                rec(cx, cy);
                break;
            case 'l':
                cx += next();
                cy += next();
                rec(cx, cy);
                break;
            case 'H':
                cx = next();
                rec(cx, cy);
                break;
            case 'h':
                cx += next();
                rec(cx, cy);
                break;
            case 'V':
                cy = next();
                rec(cx, cy);
                break;
            case 'v':
                cy += next();
                rec(cx, cy);
                break;
            case 'C': {
                const x1 = next(), y1 = next(), x2 = next(), y2 = next();
                cx = next();
                cy = next();
                rec(x1, y1);
                rec(x2, y2);
                rec(cx, cy);
                break;
            }
            case 'c': {
                const ox = cx, oy = cy;
                const dx1 = next(), dy1 = next(), dx2 = next(), dy2 = next(), dx = next(), dy = next();
                rec(ox + dx1, oy + dy1);
                rec(ox + dx2, oy + dy2);
                cx = ox + dx;
                cy = oy + dy;
                rec(cx, cy);
                break;
            }
            case 'S': {
                const x2 = next(), y2 = next();
                cx = next();
                cy = next();
                rec(x2, y2);
                rec(cx, cy);
                break;
            }
            case 's': {
                const ox = cx, oy = cy, dx2 = next(), dy2 = next(), dx = next(), dy = next();
                rec(ox + dx2, oy + dy2);
                cx = ox + dx;
                cy = oy + dy;
                rec(cx, cy);
                break;
            }
            case 'Q': {
                const x1 = next(), y1 = next();
                cx = next();
                cy = next();
                rec(x1, y1);
                rec(cx, cy);
                break;
            }
            case 'q': {
                const ox = cx, oy = cy, dx1 = next(), dy1 = next(), dx = next(), dy = next();
                rec(ox + dx1, oy + dy1);
                cx = ox + dx;
                cy = oy + dy;
                rec(cx, cy);
                break;
            }
            case 'T':
                cx = next();
                cy = next();
                rec(cx, cy);
                break;
            case 't':
                cx += next();
                cy += next();
                rec(cx, cy);
                break;
            case 'A': {
                // rx ry x-rotation large-arc sweep x y
                next();
                next();
                next();
                next();
                next();
                cx = next();
                cy = next();
                rec(cx, cy);
                break;
            }
            case 'a': {
                next();
                next();
                next();
                next();
                next();
                cx += next();
                cy += next();
                rec(cx, cy);
                break;
            }
            case 'Z':
            case 'z': break;
        }
    }
    if (xs.length === 0)
        return { x: 0, y: 0, width: 1, height: 1 };
    const minX = Math.min(...xs), minY = Math.min(...ys);
    const maxX = Math.max(...xs), maxY = Math.max(...ys);
    return {
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY)
    };
}
function sendProgress(message) {
    figma.ui.postMessage({ type: 'progress', message });
}
