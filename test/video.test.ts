// T047: ui_compare_gif. Host-runnable part: input resolution, refusals, filter construction.
// The ffmpeg and recording tests are in test/video-ffmpeg.test.ts (they need the container).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, symlink, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { compareGif, resolveClip, buildGraph, clipPathForSession, sizeWarning, MAX_GIF_BYTES } from "../src/video/compare.js";

const ID = "11111111-2222-4333-8444-555555555555";

async function reportsWithClip() {
  const root = await mkdtemp(path.join(os.tmpdir(), "t047-"));
  const dir = path.join(root, "videos", ID);
  await mkdir(dir, { recursive: true });
  const clip = clipPathForSession(root, ID);
  await writeFile(clip, "not really a webm, but not empty");
  return { root, clip };
}

test("a session id resolves to its saved clip", async () => {
  const { root, clip } = await reportsWithClip();
  const r = await resolveClip(ID, root);
  assert.deepEqual(r, { ok: true, path: clip });
  await rm(root, { recursive: true });
});

test("a path inside the reports folder resolves, absolute or relative", async () => {
  const { root, clip } = await reportsWithClip();
  assert.deepEqual(await resolveClip(clip, root), { ok: true, path: clip });
  assert.deepEqual(await resolveClip(path.relative(root, clip), root), { ok: true, path: clip });
  await rm(root, { recursive: true });
});

test("refuses a path outside the reports folder, with a one-line error", async () => {
  const { root } = await reportsWithClip();
  for (const bad of ["/etc/passwd", "../../etc/passwd", path.join(root, "..", "x.webm")]) {
    const r = await resolveClip(bad, root);
    assert.equal(r.ok, false, bad);
    if (!r.ok) {
      assert.match(r.error, /reports folder/);
      assert.ok(!r.error.includes("\n"), "one line");
    }
  }
  await rm(root, { recursive: true });
});

test("only a session recording is accepted: a page-chosen download or any other .webm is not", async () => {
  const { root } = await reportsWithClip();
  const other = "99999999-2222-4333-8444-555555555555";
  await mkdir(path.join(root, "downloads", ID), { recursive: true });
  await mkdir(path.join(root, "videos", other), { recursive: true });
  const notRecordings = [
    ["downloads", ID, "evil.webm"], // a download a page chose
    ["downloads", ID, "playlist.m3u8"],
    ["videos", other, "other-name.webm"], // not <id>/<id>.webm
    ["videos", ID, other + ".webm"], // the id twice must match
    ["..x.webm"],
  ];
  for (const parts of notRecordings) {
    await mkdir(path.dirname(path.join(root, ...parts)), { recursive: true });
    await writeFile(path.join(root, ...parts), "not empty");
    const r = await resolveClip(parts.join("/"), root);
    assert.equal(r.ok, false, parts.join("/"));
    if (!r.ok) assert.match(r.error, /not a session recording/);
  }
  await rm(root, { recursive: true });
});

test("a recording-shaped symlink to a download is refused, and so is a directory named like a recording", async () => {
  const { root } = await reportsWithClip();
  const other = "99999999-2222-4333-8444-555555555555";
  // The shape check must run on the real path: the link looks like videos/<id>/<id>.webm, its target is a download.
  await mkdir(path.join(root, "downloads", other), { recursive: true });
  await writeFile(path.join(root, "downloads", other, "evil.webm"), "not empty");
  await mkdir(path.join(root, "videos", other), { recursive: true });
  await symlink(path.join(root, "downloads", other, "evil.webm"), clipPathForSession(root, other));
  for (const input of [other, `videos/${other}/${other}.webm`]) {
    const r = await resolveClip(input, root);
    assert.equal(r.ok, false, input);
    if (!r.ok) assert.match(r.error, /not a session recording/);
  }
  const dirId = "77777777-2222-4333-8444-555555555555";
  await mkdir(clipPathForSession(root, dirId), { recursive: true });
  const d = await resolveClip(dirId, root);
  assert.equal(d.ok, false);
  if (!d.ok) assert.match(d.error, /not a file/);
  await rm(root, { recursive: true });
});

test("an uppercase session id finds the recording; an error never echoes a newline", async () => {
  const { root, clip } = await reportsWithClip();
  assert.deepEqual(await resolveClip(ID.toUpperCase(), root), { ok: true, path: clip });
  const r = await resolveClip("line one\nline two\r\u0000", root);
  assert.equal(r.ok, false);
  if (!r.ok) assert.ok(!/[\r\n\u0000]/.test(r.error), JSON.stringify(r.error));
  await rm(root, { recursive: true });
});

test("refuses a symlink inside the reports folder that points outside it", async () => {
  const { root } = await reportsWithClip();
  const link = path.join(root, "videos", "sneaky.webm");
  await symlink("/etc/passwd", link);
  const r = await resolveClip(link, root);
  assert.equal(r.ok, false);
  await rm(root, { recursive: true });
});

test("missing, empty, unknown-session and unrecorded inputs give a clear error", async () => {
  const { root } = await reportsWithClip();
  const emptyId = "88888888-2222-4333-8444-555555555555";
  await mkdir(path.join(root, "videos", emptyId), { recursive: true });
  const empty = clipPathForSession(root, emptyId);
  await writeFile(empty, "");
  const cases: Array<[string, RegExp]> = [
    [path.join(root, "videos", "nope.webm"), /not found/],
    [empty, /empty/],
    ["99999999-2222-4333-8444-555555555555", /no recording for session/],
  ];
  for (const [input, expected] of cases) {
    const r = await resolveClip(input, root);
    assert.equal(r.ok, false, input);
    if (!r.ok) assert.match(r.error, expected);
  }
  await rm(root, { recursive: true });
});

test("the filter graph reads the label from a file and never inlines it", () => {
  const label = "100% done: it's \\ fine";
  const graph = buildGraph({ width: 800, seconds: 4, labelFiles: ["/tmp/a/before.txt", "/tmp/a/after.txt"] });
  assert.ok(!graph.includes(label), "raw label must not be in the filter");
  assert.ok(!graph.includes("done"), "no label text at all");
  assert.match(graph, /textfile=/);
  assert.match(graph, /expansion=none/);
  assert.match(graph, /hstack/);
});

test("each panel is half the width and the total never exceeds width", () => {
  for (const width of [200, 321, 800, 1280]) {
    const graph = buildGraph({ width, seconds: 3, labelFiles: ["/tmp/a.txt", "/tmp/b.txt"] });
    const half = Number(/scale=(\d+):-2/.exec(graph)?.[1]);
    assert.ok(half * 2 <= width, `${half}*2 <= ${width}`);
    assert.equal(half % 2, 0, "even width for the encoder");
  }
});

test("the shorter clip is padded with its last frame", () => {
  const graph = buildGraph({ width: 800, seconds: 6, labelFiles: ["/tmp/a.txt", "/tmp/b.txt"] });
  assert.match(graph, /tpad=stop_mode=clone/);
  assert.match(graph, /trim=duration=6/);
});

test("with no ffmpeg on the PATH the error says so, in one line", async () => {
  const { root } = await reportsWithClip();
  const saved = process.env.PATH;
  process.env.PATH = "";
  try {
    const r = await compareGif({ before: ID, after: ID, maxSeconds: 15, width: 800 }, root);
    assert.deepEqual(r, { ok: false, error: "ffmpeg is not installed" });
  } finally {
    process.env.PATH = saved;
    await rm(root, { recursive: true });
  }
});

test("a GIF over 10 MB gets a warning, one under does not", () => {
  assert.equal(MAX_GIF_BYTES, 10 * 1024 * 1024);
  assert.match(sizeWarning(MAX_GIF_BYTES + 1) ?? "", /10 MB/);
  assert.equal(sizeWarning(MAX_GIF_BYTES), undefined);
});
