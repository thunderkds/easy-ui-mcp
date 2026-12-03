// T047: before/after GIF from two recorded session videos (ui_compare_gif).
// Inputs are a session id or a path inside the reports folder; ffmpeg runs without a shell.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, mkdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const MAX_GIF_BYTES = 10 * 1024 * 1024;
const GIF_FPS = 10;
const FFMPEG_TIMEOUT_MS = 120_000;
/** ffmpeg runs at once; each call is two passes of up to FFMPEG_TIMEOUT_MS. */
const MAX_CONCURRENT = 2;
let running = 0;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a recorded session's video is kept: `<reports>/videos/<id>/<id>.webm`. */
export function clipPathForSession(reportsDir: string, id: string): string {
  return path.join(reportsDir, "videos", id, `${id}.webm`);
}

export type Resolved = { ok: true; path: string } | { ok: false; error: string };

/** The only files `ui_compare_gif` reads: what `saveVideo` writes, `videos/<id>/<id>.webm`. A page-chosen
 * download under `reports/downloads/` is never one of them. */
const RECORDING = new RegExp(`^videos/(${UUID.source.slice(1, -1)})/\\1\\.webm$`, "i");

/** Caller text echoed in an error: printable ASCII only and short, so an error stays one line. */
const shown = (text: string): string => text.replace(/[^\x20-\x7e]/g, "?").slice(0, 120);

/** A session id or the path of a recording inside the reports folder -> a real, non-empty file. */
export async function resolveClip(input: string, reportsDir: string): Promise<Resolved> {
  const isId = UUID.test(input);
  const name = shown(input);
  const candidate = isId ? clipPathForSession(reportsDir, input.toLowerCase()) : path.resolve(reportsDir, input);
  let root: string;
  try {
    root = await realpath(reportsDir);
  } catch {
    return { ok: false, error: "The reports folder does not exist yet: record a session first" };
  }
  // Lexical check first, so a path outside the folder never reveals whether it exists.
  const outside = { ok: false as const, error: `${name} is outside the reports folder: pass a session id or a path under it` };
  const lexical = path.relative(path.resolve(reportsDir), candidate);
  if (lexical === ".." || lexical.startsWith(".." + path.sep) || path.isAbsolute(lexical)) return outside;
  let real: string;
  try {
    real = await realpath(candidate);
  } catch {
    return isId
      ? { ok: false, error: `no recording for session ${name.toLowerCase()}: start it with record: true` }
      : { ok: false, error: `Video not found: ${name}` };
  }
  // Checked after realpath, so a symlink inside the folder cannot point out of it.
  if (real !== root && !real.startsWith(root + path.sep)) return outside;
  if (!RECORDING.test(path.relative(root, real).split(path.sep).join("/"))) {
    return { ok: false, error: `${name} is not a session recording: pass a session id, or a path like videos/<id>/<id>.webm` };
  }
  const info = await stat(real);
  if (!info.isFile()) return { ok: false, error: `${name} is not a file` };
  if (info.size === 0) return { ok: false, error: `${name} is empty (the recording did not finish)` };
  return { ok: true, path: real };
}

export function sizeWarning(bytes: number): string | undefined {
  return bytes > MAX_GIF_BYTES
    ? `GIF is ${(bytes / 1024 / 1024).toFixed(1)} MB, over GitHub's 10 MB image limit: lower width or maxSeconds`
    : undefined;
}

/** Escape a path for use as a filter option value (our own temp dir, so only `\`, `:` and `'`). */
function filterPath(p: string): string {
  return p.replace(/[\\:']/g, (c) => `\\${c}`);
}

/**
 * The video part of the filter graph, ending at `[v]`: two panels side by side, the second
 * scaled to the first, each held on its last frame up to `seconds`, each with its label
 * read from a file (a label inlined in the filter would be parsed as filter syntax).
 */
export function buildGraph(opts: { width: number; seconds: number; labelFiles: [string, string] }): string {
  const half = Math.max(2, Math.floor(opts.width / 2 / 2) * 2);
  const s = opts.seconds;
  const label = (file: string) =>
    `drawtext=textfile='${filterPath(file)}':expansion=none:fontcolor=white:fontsize=18:box=1:boxcolor=black@0.6:boxborderw=6:x=8:y=8`;
  const hold = `tpad=stop_mode=clone:stop_duration=${s},trim=duration=${s},setpts=PTS-STARTPTS`;
  return [
    `[0:v]fps=${GIF_FPS},scale=${half}:-2,setpts=PTS-STARTPTS[a0]`,
    `[1:v]fps=${GIF_FPS},setpts=PTS-STARTPTS[b0]`,
    `[b0][a0]scale2ref[b1][a1]`,
    `[a1]${hold},${label(opts.labelFiles[0])}[a]`,
    `[b1]${hold},${label(opts.labelFiles[1])}[b]`,
    `[a][b]hstack=inputs=2[v]`,
  ].join(";");
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
  timedOut: boolean;
}

function run(cmd: string, args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, FFMPEG_TIMEOUT_MS);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-4000)));
    child.on("error", (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, missing: err.code === "ENOENT", timedOut });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, missing: false, timedOut });
    });
  });
}

/** One short line from ffmpeg's stderr, never the whole dump. */
function lastLine(stderr: string): string {
  const lines = stderr.split("\n").map((l) => l.trim()).filter(Boolean);
  return (lines[lines.length - 1] ?? "no output").slice(0, 200);
}

/** Seconds, "missing" when ffprobe is not installed, or undefined when the file is not a readable video. */
async function durationOf(file: string): Promise<number | "missing" | undefined> {
  // `-f webm` fixes the demuxer: a file under reports/ that is not a recording (a page-chosen download)
  // is never parsed as a playlist or other format that can pull in more files.
  const r = await run("ffprobe", ["-v", "error", "-f", "webm", "-show_entries", "format=duration", "-of", "csv=p=0", file]);
  if (r.missing) return "missing";
  const seconds = Number.parseFloat(r.stdout.trim());
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

export interface CompareOptions {
  before: string;
  after: string;
  label?: string;
  maxSeconds: number;
  width: number;
}

export type CompareResult =
  | { ok: true; path: string; bytes: number; warning?: string }
  | { ok: false; error: string };

/** Writes `<reports>/compare/compare-<time>.gif`. A failed run leaves no GIF behind. */
export async function compareGif(opts: CompareOptions, reportsDir: string): Promise<CompareResult> {
  if (running >= MAX_CONCURRENT) return { ok: false, error: `${MAX_CONCURRENT} GIFs are already being made: try again in a moment` };
  running++;
  try {
    return await makeGif(opts, reportsDir);
  } finally {
    running--;
  }
}

async function makeGif(opts: CompareOptions, reportsDir: string): Promise<CompareResult> {
  const before = await resolveClip(opts.before, reportsDir);
  if (!before.ok) return { ok: false, error: `before: ${before.error}` };
  const after = await resolveClip(opts.after, reportsDir);
  if (!after.ok) return { ok: false, error: `after: ${after.error}` };

  const [dA, dB] = await Promise.all([durationOf(before.path), durationOf(after.path)]);
  if (dA === "missing" || dB === "missing") return { ok: false, error: "ffmpeg is not installed" };
  if (dA === undefined || dB === undefined) {
    return { ok: false, error: `${dA === undefined ? "before" : "after"} is not a readable video (the recording may be damaged)` };
  }
  const seconds = Math.max(1, Math.ceil(Math.min(Math.max(dA, dB), opts.maxSeconds)));

  const work = await mkdtemp(path.join(os.tmpdir(), "ui-compare-"));
  const outDir = path.join(reportsDir, "compare");
  const out = path.join(outDir, `compare-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.gif`);
  try {
    const labels: [string, string] = [path.join(work, "before.txt"), path.join(work, "after.txt")];
    const text = opts.label?.trim();
    await writeFile(labels[0], text ? `${text} (before)` : "before");
    await writeFile(labels[1], text ? `${text} (after)` : "after");
    const graph = buildGraph({ width: opts.width, seconds, labelFiles: labels });
    const palette = path.join(work, "palette.png");
    // -t bounds the decoding work, not just the output; -f webm as in durationOf.
    const inputs = ["-f", "webm", "-t", String(seconds), "-i", before.path, "-f", "webm", "-t", String(seconds), "-i", after.path];

    const pass1 = await run("ffmpeg", ["-y", "-v", "error", ...inputs, "-filter_complex", `${graph};[v]palettegen[p]`, "-map", "[p]", palette]);
    if (pass1.missing) return { ok: false, error: "ffmpeg is not installed" };
    if (pass1.code !== 0) return { ok: false, error: failure(pass1) };

    await mkdir(outDir, { recursive: true });
    const pass2 = await run("ffmpeg", ["-y", "-v", "error", ...inputs, "-i", palette, "-filter_complex", `${graph};[v][2:v]paletteuse[g]`, "-map", "[g]", "-loop", "0", out]);
    if (pass2.code !== 0) {
      await rm(out, { force: true });
      return { ok: false, error: failure(pass2) };
    }
    const bytes = (await stat(out)).size;
    const warning = sizeWarning(bytes);
    return { ok: true, path: out, bytes, ...(warning && { warning }) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

function failure(r: Run): string {
  return r.timedOut ? `ffmpeg took longer than ${FFMPEG_TIMEOUT_MS / 1000} s: try a smaller width or maxSeconds` : `ffmpeg failed: ${lastLine(r.stderr)}`;
}
