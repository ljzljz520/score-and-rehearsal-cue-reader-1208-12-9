import http from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const PUBLIC = join(ROOT, "public");
const SRC = join(ROOT, "src");
const FIXTURES = join(ROOT, "fixtures");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".jsonl": "application/x-ndjson; charset=utf-8",
  ".svg": "image/svg+xml",
};

function sendFile(res, filePath) {
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("not found");
    return;
  }
  const type = MIME[extname(filePath)] ?? "application/octet-stream";
  res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
  createReadStream(filePath).pipe(res);
}

function under(base, pathname) {
  const clean = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
  const full = join(base, clean);
  return full.startsWith(base) ? full : null;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (req.method !== "GET") {
    res.writeHead(405, { "content-type": "text/plain" });
    res.end("method not allowed");
    return;
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    sendFile(res, join(PUBLIC, "index.html"));
    return;
  }
  if (url.pathname.startsWith("/src/")) {
    const file = under(SRC, url.pathname.slice("/src/".length));
    if (!file) {
      res.writeHead(403).end();
      return;
    }
    sendFile(res, file);
    return;
  }
  if (url.pathname.startsWith("/fixtures/")) {
    const file = under(FIXTURES, url.pathname.slice("/fixtures/".length));
    if (!file) {
      res.writeHead(403).end();
      return;
    }
    sendFile(res, file);
    return;
  }
  const file = under(PUBLIC, url.pathname.slice(1));
  if (!file) {
    res.writeHead(403).end();
    return;
  }
  sendFile(res, file);
});

const port = Number(process.env.PORT ?? 8787);
server.listen(port, () => {
  console.log(`score-console listening on http://localhost:${port}`);
});
