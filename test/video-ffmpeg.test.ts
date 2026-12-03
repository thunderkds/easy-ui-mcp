// T047: recording and the GIF itself. Needs Chromium and ffmpeg (the container has both);
// the ffmpeg tests skip with a reason where ffmpeg is missing. Pure logic: test/video.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, stat, rm, writeFile } from "node:fs/promises";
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

/** Width and duration of a video file, read with ffprobe. */
function probe(file: string): { width: number; duration: number } {
  const out = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width:format=duration", "-of", "json", file]);
  const json = JSON.parse(out.stdout.toString());
  return { width: Number(json.streams?.[0]?.width), duration: Number(json.format?.duration) };
}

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

test("a recorded session closed by the idle timer reports its video path", { skip: noBrowser }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-idle-"));
  let idle: Awaited<ReturnType<typeof startSession>> | undefined;
  const rec = await startSession("t047", 1500, (r) => void (idle = r), { reportsDir: dir, record: true, settings: { viewport: { width: 400, height: 300 } } });
  await getSessionPage(rec.id)!.goto(PAGE);
  for (let i = 0; i < 100 && !idle; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(idle?.status, "timed_out");
  assert.equal(idle?.videoPath, clipPathForSession(dir, rec.id));
  assert.ok((await stat(idle!.videoPath!)).size > 0);
  await rm(dir, { recursive: true });
});

test("a recorded session with extra tabs keeps only the first tab's clip", { skip: noBrowser }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-tabs-"));
  const id = await record(dir, { width: 400, height: 300 }, 800);
  const popup = await getSessionPage(id)!.context().newPage();
  await popup.goto(PAGE);
  await popup.waitForTimeout(800);
  const ended = await endSession(id);
  assert.equal(ended?.videoPath, clipPathForSession(dir, id));
  assert.deepEqual(await readdir(path.join(dir, "videos", id)), [`${id}.webm`], "the other tab's clip is not kept");
  await rm(dir, { recursive: true });
});

test("a start that fails on a bad locale with record: true leaves no videos folder and reports the locale", { skip: noBrowser }, async () => {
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
  const gif = probe(r.path);
  // Two panels of floor(500 / 2 / 2) * 2 = 250 px each: two panels wide, and never over `width`.
  assert.equal(gif.width, 500, "two panels side by side, within width");
  // As long as the longer clip: the shorter one is held, not cut.
  const longest = Math.max(probe(clipPathForSession(dir, a)).duration, probe(clipPathForSession(dir, b)).duration);
  assert.ok(Math.abs(gif.duration - Math.ceil(longest)) <= 0.5, `gif ${gif.duration}s vs longest clip ${longest}s`);
  assert.equal(r.bytes, (await stat(r.path)).size);

  // The same clip as both sides is a valid comparison, not an error.
  const same = await compareGif({ before: a, after: a, maxSeconds: 15, width: 400 }, dir);
  assert.ok(same.ok, same.ok ? "" : same.error);

  // maxSeconds caps the output length.
  const capped = await compareGif({ before: a, after: b, maxSeconds: 1, width: 500 }, dir);
  assert.ok(capped.ok, capped.ok ? "" : capped.error);
  if (capped.ok) assert.ok(probe(capped.path).duration <= 1.5, "capped at maxSeconds");
  await rm(dir, { recursive: true });
});

test("a file that is not a video is a clear error, not an ffmpeg dump", { skip: !hasFfmpeg && "ffmpeg not installed" }, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "t047-bad-"));
  const junkId = "77777777-2222-4333-8444-555555555555";
  await mkdir(path.join(dir, "videos", junkId), { recursive: true });
  await writeFile(clipPathForSession(dir, junkId), "this is plain text, not a video");
  const r = await compareGif({ before: junkId, after: junkId, maxSeconds: 15, width: 800 }, dir);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /not a readable video/);
    assert.ok(!r.error.includes("\n") && !/installed/.test(r.error));
  }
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
