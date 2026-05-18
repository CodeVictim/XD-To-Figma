/**
 * XD Rosetta Bridge — Local Server
 *
 * Receives JSON exports from the XD plugin and writes them to
 * ~/.xd-bridge/selection.json for Claude Code to read.
 *
 * Usage:
 *   node ~/Desktop/xd-rosetta/bridge/server.js
 *
 * Persistent (survives terminal close):
 *   nohup node ~/Desktop/xd-rosetta/bridge/server.js > ~/.xd-bridge/server.log 2>&1 &
 *
 * Check if running:  lsof -i :7654
 * Kill it:           kill $(lsof -t -i :7654)
 */

const http = require("http");
const fs   = require("fs");
const path = require("path");
const os   = require("os");

const PORT    = 7654;
const OUT_DIR = path.join(os.homedir(), ".xd-bridge");
const OUT_FILE = path.join(OUT_DIR, "selection.json");

// Ensure output directory exists
if (!fs.existsSync(OUT_DIR)) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`Created output directory: ${OUT_DIR}`);
}

const server = http.createServer((req, res) => {
  // CORS headers — XD's webview needs these
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  // Preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  // ── GET /ping — health check ──────────────────────────────
  if (req.method === "GET" && req.url === "/ping") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", port: PORT }));
    return;
  }

  // ── POST /update — receive XD export ─────────────────────
  if (req.method === "POST" && req.url === "/update") {
    let body = "";

    req.on("data", chunk => { body += chunk.toString(); });

    req.on("end", () => {
      try {
        // Validate it's parseable JSON before writing
        const parsed = JSON.parse(body);
        const nodeCount = parsed.nodeCount || (parsed.nodes ? parsed.nodes.length : "?");
        const docName   = parsed.document || "Unknown document";

        fs.writeFileSync(OUT_FILE, body, "utf8");

        const timestamp = new Date().toLocaleTimeString();
        console.log(`[${timestamp}] Updated: ${nodeCount} node(s) from "${docName}" → ${OUT_FILE}`);

        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok", nodeCount, file: OUT_FILE }));

      } catch (err) {
        console.error("❌ Failed to parse/write JSON:", err.message);
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "error", message: err.message }));
      }
    });

    return;
  }

  // ── GET /read — optional: let Claude fetch directly via HTTP ─
  if (req.method === "GET" && req.url === "/read") {
    if (fs.existsSync(OUT_FILE)) {
      const data = fs.readFileSync(OUT_FILE, "utf8");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(data);
    } else {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "error", message: "No selection exported yet." }));
    }
    return;
  }

  // 404 for everything else
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "not found" }));
});

server.listen(PORT, "127.0.0.1", () => {
  console.log("╔══════════════════════════════════════════════════╗");
  console.log("║        XD Rosetta Bridge — Server Ready          ║");
  console.log("╠══════════════════════════════════════════════════╣");
  console.log(`║  Listening on  http://127.0.0.1:${PORT}            ║`);
  console.log(`║  Writing to    ${OUT_FILE.replace(os.homedir(), "~")}  ║`);
  console.log("╠══════════════════════════════════════════════════╣");
  console.log("║  Endpoints:                                       ║");
  console.log("║    GET  /ping    — health check                   ║");
  console.log("║    POST /update  — receive XD selection export    ║");
  console.log("║    GET  /read    — read last exported selection   ║");
  console.log("╠══════════════════════════════════════════════════╣");
  console.log("║  In Claude Code:                                  ║");
  console.log('║    Read "~/.xd-bridge/selection.json"             ║');
  console.log("╚══════════════════════════════════════════════════╝");
});

server.on("error", err => {
  if (err.code === "EADDRINUSE") {
    console.error(`❌ Port ${PORT} is already in use.`);
    console.error(`   Check if another instance is running: lsof -i :${PORT}`);
    console.error(`   Kill it with: kill $(lsof -t -i :${PORT})`);
  } else {
    console.error("❌ Server error:", err);
  }
  process.exit(1);
});
