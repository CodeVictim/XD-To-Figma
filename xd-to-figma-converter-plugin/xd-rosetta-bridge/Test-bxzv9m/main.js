/**
 * XD Rosetta Bridge — Adobe XD Plugin
 *
 * Exports the current selection as structured JSON and POSTs it to the
 * local bridge server (http://127.0.0.1:7654/update), which writes it to
 * ~/.xd-bridge/selection.json for Claude Code to read.
 *
 * Fallback: if the server isn't running, the JSON is copied to clipboard.
 */

const { selection, root } = require("scenegraph");
const { shell } = require("uxp");

// ── Panel UI ─────────────────────────────────────────────────────────────────

let panel;

function create() {
  const HTML = `
    <style>
      * { box-sizing: border-box; margin: 0; padding: 0; }
      body {
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 12px;
        color: #e5e5e5;
        background: #2c2c2c;
        padding: 12px;
      }
      h2 {
        font-size: 13px;
        font-weight: 600;
        margin-bottom: 6px;
        color: #ffffff;
      }
      p {
        font-size: 11px;
        color: #aaa;
        margin-bottom: 12px;
        line-height: 1.5;
      }
      button {
        width: 100%;
        padding: 8px 12px;
        background: #18a0fb;
        color: white;
        border: none;
        border-radius: 6px;
        font-size: 12px;
        font-weight: 500;
        cursor: pointer;
        margin-bottom: 8px;
      }
      button:hover { background: #0d8de0; }
      button.secondary {
        background: #444;
        color: #e5e5e5;
      }
      button.secondary:hover { background: #555; }
      #status {
        font-size: 11px;
        color: #aaa;
        margin-top: 8px;
        min-height: 16px;
        line-height: 1.5;
        word-break: break-word;
      }
      #status.success { color: #51cf66; }
      #status.error   { color: #ff6b6b; }
      #status.info    { color: #74c0fc; }
      .divider {
        border: none;
        border-top: 1px solid #444;
        margin: 10px 0;
      }
      .label {
        font-size: 10px;
        text-transform: uppercase;
        letter-spacing: 0.05em;
        color: #888;
        margin-bottom: 4px;
      }
    </style>

    <h2>XD Rosetta Bridge</h2>
    <p>Select elements on the canvas, then click Export to send them to Claude Code.</p>

    <button id="btn-export">Export Selection for Claude</button>
    <button id="btn-all" class="secondary">Export All (current artboard)</button>

    <hr class="divider">

    <div class="label">Server</div>
    <button id="btn-ping" class="secondary">Check Server Status</button>

    <div id="status">Ready</div>
  `;

  panel = document.createElement("div");
  panel.innerHTML = HTML;

  panel.querySelector("#btn-export").addEventListener("click", () => exportNodes(false));
  panel.querySelector("#btn-all").addEventListener("click", () => exportNodes(true));
  panel.querySelector("#btn-ping").addEventListener("click", pingServer);

  return panel;
}

// ── Export Logic ─────────────────────────────────────────────────────────────

async function exportNodes(exportAll) {
  setStatus("Collecting nodes...", "info");

  let nodes;
  if (exportAll) {
    // Export everything on the current artboard
    const artboard = selection.editContext;
    nodes = artboard ? Array.from(artboard.children) : Array.from(root.children);
  } else {
    nodes = Array.from(selection.items);
  }

  if (nodes.length === 0) {
    setStatus("Nothing selected. Select elements on the canvas first.", "error");
    return;
  }

  const docName = root.name || "Untitled";
  const payload = {
    document: docName,
    exportedAt: new Date().toISOString(),
    nodeCount: nodes.length,
    nodes: nodes.map(n => serializeNode(n, 0))
  };

  const json = JSON.stringify(payload, null, 2);
  setStatus(`Serialized ${nodes.length} node(s). Sending...`, "info");

  // Try to POST to bridge server
  const sent = await postToBridge(json);

  if (sent) {
    setStatus(`✅ Sent ${nodes.length} node(s) to Claude Code.\nFile: ~/.xd-bridge/selection.json`, "success");
  } else {
    // Fallback: copy to clipboard
    await copyToClipboard(json);
    setStatus(`⚠️ Server not running — copied to clipboard instead.\nStart server: node ~/Desktop/xd-rosetta/bridge/server.js`, "error");
  }
}

// ── Node Serializer ───────────────────────────────────────────────────────────

function serializeNode(node, depth) {
  const result = {
    name: node.name || "(unnamed)",
    type: node.constructor.name,
    depth
  };

  // Bounds
  try {
    const gb = node.globalBounds;
    result.globalBounds = { x: r(gb.x), y: r(gb.y), width: r(gb.width), height: r(gb.height) };
  } catch (e) {}

  try {
    const lb = node.localBounds;
    result.localBounds = { x: r(lb.x), y: r(lb.y), width: r(lb.width), height: r(lb.height) };
  } catch (e) {}

  // Visibility and opacity
  if (node.visible !== undefined) result.visible = node.visible;
  if (node.opacity !== undefined && node.opacity !== 1) result.opacity = r(node.opacity);
  if (node.rotation !== undefined && node.rotation !== 0) result.rotation = r(node.rotation);

  // Fill
  try {
    if (node.fill) {
      result.fill = serializeFill(node.fill);
    }
  } catch (e) {}

  // Stroke
  try {
    if (node.stroke) {
      result.stroke = {
        color: colorToHex(node.stroke),
        width: node.strokeWidth,
        position: node.strokePosition
      };
    }
  } catch (e) {}

  // Shadow
  try {
    if (node.shadow && node.shadow.visible) {
      const s = node.shadow;
      result.shadow = {
        x: s.x, y: s.y,
        blur: s.blur,
        color: colorToHex(s.color)
      };
    }
  } catch (e) {}

  // Blur
  try {
    if (node.blur && node.blur.visible) {
      result.blur = { amount: node.blur.blurAmount };
    }
  } catch (e) {}

  // Corner radius
  try {
    if (node.cornerRadii) {
      const cr = node.cornerRadii;
      if (cr.topLeft || cr.topRight || cr.bottomLeft || cr.bottomRight) {
        result.cornerRadii = cr;
      }
    } else if (node.cornerRadius) {
      result.cornerRadius = node.cornerRadius;
    }
  } catch (e) {}

  // Text properties
  try {
    if (node.text !== undefined) {
      result.text = node.text;
      result.fontSize = node.fontSize;
      result.fontFamily = node.fontFamily;
      result.fontStyle = node.fontStyle;
      result.textAlign = node.textAlign;
      result.lineSpacing = node.lineSpacing;
      result.charSpacing = node.charSpacing;
    }
  } catch (e) {}

  // Path data
  try {
    if (node.pathData) {
      result.pathData = node.pathData;
    }
  } catch (e) {}

  // Children
  try {
    if (node.children && node.children.length > 0) {
      result.children = Array.from(node.children).map(c => serializeNode(c, depth + 1));
    }
  } catch (e) {}

  return result;
}

function serializeFill(fill) {
  if (!fill) return null;
  const type = fill.constructor.name;

  if (type === "Color") {
    return { type: "solid", color: colorToHex(fill) };
  }

  if (type === "LinearGradient" || type === "RadialGradient") {
    return {
      type: type === "LinearGradient" ? "linear" : "radial",
      stops: fill.colorStops.map(s => ({
        stop: s.stop,
        color: colorToHex(s.color)
      }))
    };
  }

  if (type === "ImageFill") {
    return { type: "image" };
  }

  return { type: type.toLowerCase() };
}

function colorToHex(color) {
  if (!color) return null;
  try {
    const r = Math.round(color.r).toString(16).padStart(2, "0");
    const g = Math.round(color.g).toString(16).padStart(2, "0");
    const b = Math.round(color.b).toString(16).padStart(2, "0");
    const hex = `#${r}${g}${b}`;
    if (color.a !== undefined && color.a < 255) {
      return { hex, alpha: r2(color.a / 255) };
    }
    return hex;
  } catch (e) {
    return null;
  }
}

function r(n)  { return Math.round(n * 100) / 100; }
function r2(n) { return Math.round(n * 100) / 100; }

// ── Bridge Server Communication ───────────────────────────────────────────────

async function postToBridge(json) {
  try {
    const response = await fetch("http://127.0.0.1:7654/update", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: json
    });
    return response.ok;
  } catch (e) {
    return false;
  }
}

async function pingServer() {
  setStatus("Checking server...", "info");
  try {
    const response = await fetch("http://127.0.0.1:7654/ping", { method: "GET" });
    if (response.ok) {
      setStatus("✅ Server is running on port 7654.", "success");
    } else {
      setStatus("⚠️ Server responded but with an error.", "error");
    }
  } catch (e) {
    setStatus("❌ Server not running.\n\nStart it with:\nnode ~/Desktop/xd-rosetta/bridge/server.js", "error");
  }
}

// ── Clipboard Fallback ────────────────────────────────────────────────────────

async function copyToClipboard(text) {
  try {
    // UXP clipboard API
    const clipboard = require("clipboard");
    clipboard.copyText(text);
  } catch (e) {
    // Fallback: write to a textarea and exec copy
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    } catch (e2) {}
  }
}

// ── Status Helper ─────────────────────────────────────────────────────────────

function setStatus(message, type) {
  const el = panel.querySelector("#status");
  el.textContent = message;
  el.className = type || "";
}

// ── Plugin Entry Point ────────────────────────────────────────────────────────

module.exports = {
  panels: {
    "xd-rosetta-bridge": {
      show({ node }) {
        node.appendChild(create());
      }
    }
  }
};
