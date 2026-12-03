// T047: recording and the GIF itself. Needs Chromium and ffmpeg (the container has both);
// the ffmpeg tests skip with a reason where ffmpeg is missing. Pure logic: test/video.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, stat, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startSession, endSession, getSessionPage } from "../src/tools/session.js";
import { compareGif, clipPathForSession } from "../src/video/compare.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const hasBrowser = await chromium.launch().then((b) => b.close().then(() => true), () => false);
const noBrowser = !hasBrowser && "Chromium not launchable here (run in the container)";
const noRecorder = (!hasFfmpeg && "ffmpeg not installed") || noBrowser;
const PAGE = "data:text/html,<body style='background:%23123'><h1 id=h>hello</h1><script>setTimeout(()=>h.textContent='changed',700)</script></body>";

async function record(reportsDir: string, viewport: { width: number; height: number }, wait: number) {
  const rec = await startSession("t047", 60_000, undefined, { reportsDir, record: true, settings: { viewport } });
  // A recording needs a live page for a moment; use the session's own page through a fresh navigation.
  const page = getSessionPage(rec.id)!;
  await page.goto(PAGE);
  await page.waitForTimeout(wait);
  return rec.id;
}

test("record: true leaves a non-empty .webm and returns its path", { skip: noBrowser }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-rec-"));
  const id = await record(dir, { width: 400, height: 300 }, 1200);
  const ended = await endSession(id);
  assert.equal(ended?.videoPath, clipPathForSession(dir, id));
  assert.ok((await stat(ended!.videoPath!)).size > 0);
  assert.deepEqual(await readdir(path.join(dir, "videos", id)), [`${id}.webm`], "only the session clip is kept");
  await rm(dir, { recursive: true });
});

test("record off leaves no video and no videoPath", { skip: noBrowser }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-norec-"));
  const rec = await startSession("t047", 60_000, undefined, { reportsDir: dir });
  const ended = await endSession(rec.id);
  assert.equal(ended?.videoPath, undefined);
  await assert.rejects(readdir(path.join(dir, "videos")), /ENOENT/);
  await rm(dir, { recursive: true });
});

test("a failed start with record: true leaves no empty videos folder", { skip: noBrowser }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-fail-"));
  await assert.rejects(
    startSession("t047", 60_000, undefined, { reportsDir: dir, record: true, settings: { locale: "not a locale!!" } }),
    /locale/i
  );
  const left = await readdir(path.join(dir, "videos")).catch(() => []);
  assert.deepEqual(left, []);
  await rm(dir, { recursive: true });
});

test("two clips of different length and size make one valid GIF no wider than width", { skip: noRecorder }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-gif-"));
  const a = await record(dir, { width: 400, height: 300 }, 1500);
  const b = await record(dir, { width: 360, height: 280 }, 2600);
  await endSession(a);
  await endSession(b);
  const r = await compareGif({ before: a, after: b, label: "100%: it's \\ ok", maxSeconds: 15, width: 500 }, dir);
  assert.ok(r.ok, r.ok ? "" : r.error);
  if (!r.ok) return;
  const head = (await readFile(r.path)).subarray(0, 6).toString("ascii");
  assert.match(head, /^GIF8[79]a$/);
  const probe = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width", "-of", "csv=p=0", r.path]);
  const width = Number(probe.stdout.toString().trim());
  assert.ok(width > 0 && width <= 500, `width ${width}`);
  assert.equal(r.bytes, (await stat(r.path)).size);
  await rm(dir, { recursive: true });
});

test("a missing input is a clear error and leaves no GIF", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-miss-"));
  const r = await compareGif({ before: "nope.webm", after: "nope.webm", maxSeconds: 15, width: 800 }, dir);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /^before: /);
    assert.ok(!/ffmpeg|stack|at /i.test(r.error));
  }
  await assert.rejects(readdir(path.join(dir, "compare")), /ENOENT/);
  await rm(dir, { recursive: true, force: true });
});
