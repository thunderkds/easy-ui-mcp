// T047: the same flow through the real MCP server, so the server wiring is pinned: `record` reaches
// startSession, `Video:` is appended to the ui_end_session text only when a clip exists, and the
// ui_compare_gif handler returns the GIF line or a one-line error. Needs port 8765 free (as
// multi-session.test.ts) and, to skip nothing, Chromium and ffmpeg (the container has both).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const BASE_URL = "http://localhost:8765";
const REPORTS_DIR = path.join(process.cwd(), "reports");
const hasBrowser = await chromium.launch().then((b) => b.close().then(() => true), () => false);
const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const noBrowser = !hasBrowser && "Chromium not launchable here (run in the container)";
const noRecorder = noBrowser || (!hasFfmpeg && "ffmpeg not installed");

let server: ChildProcessWithoutNullStreams | undefined;
let pages: http.Server | undefined;
let pageUrl = "";
const made: string[] = [];

before(async () => {
  if (noBrowser) return;
  pages = http.createServer((_q, r) => {
    r.setHeader("content-type", "text/html");
    r.end("<body><h1>t047</h1><script>setInterval(()=>{document.title=String(Date.now())},200)</script></body>");
  });
  await new Promise<void>((resolve) => pages!.listen(0, "127.0.0.1", resolve));
  pageUrl = `http://127.0.0.1:${(pages.address() as { port: number }).port}/`;
  server = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], { stdio: "pipe" });
  for (const deadline = Date.now() + 15_000; ; ) {
    try {
      if ((await fetch(`${BASE_URL}/health`)).ok) break;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) throw new Error("server did not become healthy in time");
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
});

after(async () => {
  pages?.close();
  if (server && server.exitCode === null) {
    const exited = new Promise<void>((resolve) => server!.once("exit", () => resolve()));
    server.kill("SIGTERM");
    await exited;
  }
  for (const p of made) rmSync(p, { recursive: true, force: true });
});

async function connect() {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE_URL}/mcp`));
  const client = new Client({ name: "video-mcp-test", version: "0.0.0" });
  await client.connect(transport);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { isError: r.isError === true, text: r.content[0]?.text ?? "" };
  };
  return { client, transport, call };
}

/** Starts, visits the page for a moment, ends: returns the id and the end reply. */
async function session(call: Awaited<ReturnType<typeof connect>>["call"], args: Record<string, unknown>) {
  const start = await call("ui_start_session", { target: "t047-mcp", viewport: { width: 400, height: 320 }, ...args });
  assert.equal(start.isError, false, start.text);
  const id = /Session ([0-9a-f-]{36}) started/.exec(start.text)?.[1];
  assert.ok(id, start.text);
  made.push(path.join(REPORTS_DIR, "videos", id));
  assert.equal(start.text.includes(", recording"), args.record === true, start.text);
  assert.equal((await call("ui_navigate", { url: pageUrl, session_id: id })).isError, false);
  await new Promise((resolve) => setTimeout(resolve, 1200));
  const end = await call("ui_end_session", { session_id: id });
  assert.equal(end.isError, false, end.text);
  for (const f of readdirSync(REPORTS_DIR)) if (f.endsWith(`-${id.slice(0, 8)}.json`) || f.endsWith(`-${id.slice(0, 8)}.html`)) made.push(path.join(REPORTS_DIR, f));
  return { id, end: end.text };
}

test("ui_start_session record:true -> ui_end_session names the video; without record it does not", { skip: noBrowser }, async () => {
  const conn = await connect();
  const on = await session(conn.call, { record: true });
  const clip = path.join(REPORTS_DIR, "videos", on.id, `${on.id}.webm`);
  assert.ok(on.end.endsWith(`. Video: ${clip}`), on.end);
  assert.ok(statSync(clip).size > 0);

  const off = await session(conn.call, {});
  assert.match(off.end, /^Session [0-9a-f-]{36} ended \(passed\)\. Reports: \S+\.json, \S+\.html$/, "reply unchanged without record");
  assert.ok(!off.end.includes("Video"));
  await conn.transport.terminateSession().catch(() => undefined);
  await conn.client.close().catch(() => undefined);
});

test("ui_compare_gif through the server: a GIF line for two recordings, a one-line error otherwise", { skip: noRecorder }, async () => {
  const conn = await connect();
  const a = await session(conn.call, { record: true });
  const b = await session(conn.call, { record: true });
  const ok = await conn.call("ui_compare_gif", { before: a.id, after: b.id, label: "mcp", maxSeconds: 2, width: 400 });
  assert.equal(ok.isError, false, ok.text);
  const gif = /^GIF written: (\S+\.gif) \((\d+) KB\)$/.exec(ok.text);
  assert.ok(gif, ok.text);
  made.push(path.dirname(gif[1]) === path.join(REPORTS_DIR, "compare") ? gif[1] : "");
  assert.ok(statSync(gif[1]).size > 0);

  for (const [args, expected] of [
    [{ before: "/etc/passwd", after: b.id }, /^Could not make the GIF: before: .* is outside the reports folder/],
    [{ before: a.id, after: "99999999-2222-4333-8444-555555555555" }, /^Could not make the GIF: after: no recording for session /],
  ] as const) {
    const r = await conn.call("ui_compare_gif", args);
    assert.equal(r.isError, true);
    assert.match(r.text, expected);
    assert.ok(!r.text.includes("\n"));
  }
  await conn.transport.terminateSession().catch(() => undefined);
  await conn.client.close().catch(() => undefined);
});
