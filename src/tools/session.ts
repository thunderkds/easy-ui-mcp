// Session lifecycle: brackets a test run between ui_start_session/ui_end_session.
// T003 — see tasks/TASK_GUIDE_T003.md.
//
// Each session owns a fresh Playwright browser + browser context (its own page),
// so concurrent sessions cannot corrupt or merge each other's browser state
// (Acceptance Criterion 5). Sessions are keyed by a random session id, independent
// of the MCP transport session. One MCP connection may hold several (T029); which
// connection owns which id is tracked in connection-sessions.ts, not here.

import { chromium, devices, type Browser, type BrowserContext, type Dialog, type Page, type Video } from "playwright";
import { randomUUID } from "node:crypto";
import { truncate } from "../reports/index.js";
import { clipPathForSession } from "../video/compare.js";
import { mkdir, stat, rm, rename, readdir } from "node:fs/promises";
import path from "node:path";

export interface LoggedAction {
  timestamp: string;
  action: string;
  args?: Record<string, unknown>;
  ok: boolean;
  detail?: string;
  /**
   * A soft outcome: recorded and shown, but never condemns the session (T013/FR-014).
   * Only meaningful when `ok` is false — a soft check that *ran* and evaluated falsy.
   * A check that could not run at all (no page, expression threw) is a harness error
   * and stays hard, so `soft` is not set for it.
   */
  soft?: boolean;
  /** Caller-supplied intent label this action belongs to (T014/FR-016). Absent for
   * actions recorded before the first ui_step. */
  step?: string;
}

/** A browser-side problem observed during the session. Surfaced in the report but
 * never changes session status (T014/FR-018) — a console error is information, and
 * failing the run on one would re-create the false-verdict problem T013 fixed. */
export interface PageIssue {
  timestamp: string;
  kind: "console" | "pageerror" | "requestfailed" | "httperror";
  text: string;
}

/** Cap on retained page issues. An app in a redirect loop can emit thousands, and
 * the report must not become the 300 KB artifact T013 just shrank. */
export const MAX_PAGE_ISSUES = 50;

/** Cap on lines one ui_get_logs call returns (T033). */
export const MAX_LOG_LINES = 50;

/** Caps on what one session may save from the page under test (a hostile page must not fill the reports volume). */
export interface SessionLimits {
  maxDownloadBytes: number;
  maxDownloads: number;
}
export const DEFAULT_SESSION_LIMITS: SessionLimits = { maxDownloadBytes: 25 * 1024 * 1024, maxDownloads: 20 };

/** At most this many notice lines ride one tool response; the rest collapse into "+N more". */
export const MAX_NOTICES_PER_RESPONSE = 10;

/** Downloads are saved to `<reports dir>/downloads/<session id>/`. */
const DEFAULT_REPORTS_DIR = path.join(process.cwd(), "reports");
/** Playwright's own default context size; a recording needs an explicit size. */
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

/**
 * True when an outcome should fail the session. A soft outcome never does;
 * everything else follows the original rule (any `ok: false` fails the run).
 *
 * Extracted so the semantics are unit-testable — `recordAction` itself lives
 * inside a per-connection closure in server.ts and cannot be called directly.
 */
export function isFatalOutcome(entry: LoggedAction): boolean {
  return entry.ok === false && entry.soft !== true;
}

/** `timed_out`: closed by the idle timer, not by ui_end_session (T029/D5). */
export type SessionStatus = "running" | "passed" | "failed" | "timed_out";

/** Browser-context settings a session can start with (T032/FR-024). All optional;
 * with none, the context is Playwright's default (1280x720, desktop). */
export interface SessionSettings {
  /** A Playwright `devices` name, e.g. "iPhone 13": sets viewport, user agent, scale factor, mobile, touch. */
  device?: string;
  /** Explicit size; overrides the device's own viewport. */
  viewport?: { width: number; height: number };
  colorScheme?: "light" | "dark";
  locale?: string;
  timezoneId?: string;
}

/**
 * Playwright `newContext` options for `settings`, or an error naming valid device
 * names when `device` is unknown. Pure, so the merge rules are unit-testable.
 */
export function resolveContextOptions(
  settings: SessionSettings = {}
): { ok: true; options: Parameters<Browser["newContext"]>[0] } | { ok: false; error: string } {
  const { device, viewport, colorScheme, locale, timezoneId } = settings;
  let base = {};
  if (device !== undefined) {
    // Own keys only: "constructor" / "__proto__" are not devices.
    const known = Object.hasOwn(devices, device) ? devices[device] : undefined;
    if (!known) {
      const names = Object.keys(devices);
      const needle = device.toLowerCase();
      const close = names.filter((n) => n.toLowerCase().includes(needle));
      const fallback = ["iPhone 13", "Pixel 7", "iPad Pro 11", "Galaxy S9+"].filter((n) => n in devices);
      const sample = (close.length > 0 ? close : fallback).slice(0, 5);
      return {
        ok: false,
        error: `Unknown device "${device}". Valid names include: ${sample.map((n) => `"${n}"`).join(", ")} (${names.length} in total)`,
      };
    }
    base = known;
  }
  return {
    ok: true,
    options: {
      ...base,
      ...(viewport && { viewport }),
      ...(colorScheme && { colorScheme }),
      ...(locale && { locale }),
      ...(timezoneId && { timezoneId }),
    },
  };
}

export interface SessionRecord {
  id: string;
  target: string;
  status: SessionStatus;
  startedAt: string;
  endedAt?: string;
  actions: LoggedAction[];
  failureScreenshot?: string;
  /** Auto-failure screenshots taken so far, against DEFAULT_FAILURE_SCREENSHOT_BUDGET. */
  failureScreenshotCount?: number;
  /** Set once the budget is exhausted, so the report can say captures were dropped
   * rather than silently omitting them (NFR-008). */
  screenshotBudgetReached?: boolean;
  /** Console errors, uncaught page errors, and failed requests seen during the run. */
  issues?: PageIssue[];
  /** Set once MAX_PAGE_ISSUES is hit, so the report says issues were dropped. */
  issuesTruncated?: boolean;
  /** Context settings the session started with; absent when none were given. */
  settings?: SessionSettings;
  /** Set once the session ends, when it was started with `record: true` and the clip is non-empty (T047). */
  videoPath?: string;
}

interface Session extends SessionRecord {
  /** The first tab's recording; only with `record: true`. Other tabs' clips are not kept as the session video. */
  video?: Video;
  browser: Browser;
  context: BrowserContext;
  /** The current tab: the page every tool acts on (T033). */
  page: Page;
  /** Idle timer: re-armed whenever the last in-flight call ends (T029). */
  timeoutHandle?: ReturnType<typeof setTimeout>;
  idleMs: number;
  onIdle?: IdleCallback;
  /** Tool calls running right now; the idle timer never closes a session while > 0. */
  inFlight: number;
  /** Every open tab in opening order; tab numbers shown to the agent are 1-based. */
  tabs: Page[];
  reportsDir: string;
  /** One-shot messages ("New tab opened", "Downloaded") appended to the next tool response. */
  notices: string[];
  /** Console warnings: readable via ui_get_logs(level: "warning") only, never in the report. */
  warnings: PageIssue[];
  /** How much of issues/warnings ui_get_logs has already returned. */
  logCursor: { issues: number; warnings: number };
  downloadCount: number;
  downloadNames: Set<string>;
  limits: SessionLimits;
  /** Whether native dialogs are held for ui_dialog (T031); applied to every tab. */
  holdDialogs: boolean;
  /** Label set by the most recent ui_step; stamped onto subsequent actions. */
  currentStep?: string;
}

/** Handed the final record of a session the idle timer just closed. Must not be relied
 * on to succeed: a throw or rejection is logged and swallowed. */
export type IdleCallback = (record: SessionRecord) => void | Promise<void>;

/** How long a session may sit with no tool call before it is closed (T029/D4). */
export const DEFAULT_TIMEOUT_MS = Number(process.env.SESSION_TIMEOUT_MS ?? 10 * 60 * 1000);

/** Max auto-failure screenshots per session. Beyond this the run keeps going but
 * stops writing PNGs, and the report records that captures were dropped. */
export const DEFAULT_FAILURE_SCREENSHOT_BUDGET = Number(process.env.FAILURE_SCREENSHOT_BUDGET ?? 3);

const sessions = new Map<string, Session>();

/**
 * Start a new session: launches a fresh browser + context + page, isolated
 * from any other session. The session is closed if it sits idle for `timeoutMs`
 * (measured from the last tool call, see beginCall/endCall), so one left open
 * with no `ui_end_session()` call does not leak the browser process
 * (Acceptance Criterion 6). When `onIdle` is given it receives the final record
 * so the caller can still write the report; without it the session is just closed.
 *
 * `holdDialogs` (T031, default false): hold native dialogs open for the agent to answer
 * with ui_dialog. Only callers that CAN answer (the MCP `ui_start_session`) set it; REST
 * /api/run-test cannot, so there a dialog is logged and dismissed at once, as before.
 *
 * `settings` (T032): browser-context options (viewport, device, colour scheme, locale,
 * timezone); each session gets its own context, so two sessions can differ.
 */
export async function startSession(
  target: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  onIdle?: IdleCallback,
  options: { holdDialogs?: boolean; settings?: SessionSettings; reportsDir?: string; limits?: Partial<SessionLimits>; record?: boolean } = {}
): Promise<SessionRecord> {
  const { settings } = options;
  const resolved = resolveContextOptions(settings);
  if (!resolved.ok) throw new Error(resolved.error);
  const id = randomUUID();
  const reportsDir = options.reportsDir ?? DEFAULT_REPORTS_DIR;
  const videoDir = path.join(reportsDir, "videos", id);
  const browser = await chromium.launch({ headless: true });
  let context: BrowserContext;
  let page: Page;
  try {
    context = await browser.newContext({
      ...resolved.options,
      ...(options.record && { recordVideo: { dir: videoDir, size: resolved.options?.viewport ?? DEFAULT_VIEWPORT } }),
    });
    page = await context.newPage();
  } catch (err) {
    // e.g. an invalid locale or timezone id: do not leak the browser process.
    await browser.close().catch(() => undefined);
    await rm(videoDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  const video = options.record ? page.video() : null;

  const session: Session = {
    id,
    target,
    status: "running",
    startedAt: new Date().toISOString(),
    actions: [],
    issues: [],
    ...(settings && Object.keys(settings).length > 0 && { settings: { ...settings } }),
    ...(video && { video }),
    browser,
    context,
    page,
    idleMs: timeoutMs,
    onIdle,
    inFlight: 0,
    tabs: [page],
    reportsDir,
    notices: [],
    warnings: [],
    logCursor: { issues: 0, warnings: 0 },
    downloadCount: 0,
    downloadNames: new Set(),
    limits: { ...DEFAULT_SESSION_LIMITS, ...options.limits },
    holdDialogs: options.holdDialogs === true,
  };
  armIdleTimer(session);
  sessions.set(id, session);
  trackPage(session, page);
  // target=_blank links and window.open: the new tab is tracked but not switched to.
  context.on("page", (opened) => {
    // The first tab after every tab closed is the blank replacement from onTabClosed.
    const replacement = session.tabs.length === 0;
    session.tabs.push(opened);
    trackPage(session, opened);
    if (replacement) {
      session.page = opened;
      session.notices.push("All tabs closed; opened a blank tab");
    } else {
      session.notices.push(`New tab opened: ${redactUrl(opened.url())} (tab ${session.tabs.length})`);
    }
  });
  return toRecord(session);
}

function armIdleTimer(session: Session): void {
  clearTimeout(session.timeoutHandle);
  session.timeoutHandle = setTimeout(() => {
    void closeIdleSession(session.id);
  }, session.idleMs);
  // Don't let this timer keep the process alive on its own.
  session.timeoutHandle.unref?.();
}

/** A tool call is starting on this session: stop the idle clock until it ends. */
export function beginCall(id: string): void {
  const session = sessions.get(id);
  if (!session) return;
  session.inFlight++;
  clearTimeout(session.timeoutHandle);
}

/** A tool call finished: when none are left running, idle time counts from now. */
export function endCall(id: string): void {
  const session = sessions.get(id);
  if (!session) return;
  session.inFlight = Math.max(0, session.inFlight - 1);
  if (session.inFlight === 0) armIdleTimer(session);
}

/** "10 min" / "1.5 min" / "0.5 s": the idle limit as a person would say it. */
export function formatIdle(ms: number): string {
  return ms >= 60_000 ? `${Number((ms / 60_000).toFixed(1))} min` : `${Number((ms / 1000).toFixed(1))} s`;
}

/** A URL safe to log: the query string and fragment may hold tokens, so they are dropped. */
function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    if (url.protocol === "http:" || url.protocol === "https:") {
      return `${url.origin}${url.pathname}${url.search ? "?…" : ""}`;
    }
  } catch {
    // not a URL: fall through to the plain truncation below
  }
  return raw.length > 120 ? `${raw.slice(0, 120)}…` : raw;
}

/** Everything that must hold for every tab the session owns. */
function trackPage(session: Session, page: Page): void {
  attachIssueListeners(session, page);
  // Same dialog handling on every tab, so a popup's alert is held (or logged) like the first tab's.
  attachDialogHandler(
    page,
    (entry) => {
      if (session.currentStep) entry.step = session.currentStep;
      session.actions.push(entry);
    },
    session.holdDialogs
  );
  page.on("download", (download) => void saveDownload(session, download));
  page.on("close", () => onTabClosed(session, page));
}

/** A tab closed by the page itself (an OAuth popup finishing). `closeTab` removes its tab first, so it never lands here. */
function onTabClosed(session: Session, page: Page): void {
  if (!sessions.has(session.id)) return;
  const i = session.tabs.indexOf(page);
  if (i < 0) return;
  session.tabs.splice(i, 1);
  let notice = `Tab ${i + 1} closed`;
  if (session.tabs.length === 0) {
    // A session with no tab can only end failed, so open a blank one (announced by the context "page" handler).
    void session.context.newPage().catch(() => undefined);
    return;
  } else if (session.page === page) {
    session.page = session.tabs[Math.max(0, i - 1)];
    notice += `; now on tab ${session.tabs.indexOf(session.page) + 1}`;
  }
  session.notices.push(notice);
}

/** A file name from the page-suggested one: no directories, no leading dots, no odd characters. */
function safeFileName(suggested: string): string {
  const base = path
    .basename(suggested.replace(/\\/g, "/"))
    .replace(/[^\w.\- ]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return base.trim() === "" ? "download" : base;
}

/** Save a download under reports/downloads/<session>/, log it, and announce it on the next response. */
async function saveDownload(
  session: Session,
  download: { suggestedFilename(): string; saveAs(target: string): Promise<void>; cancel?(): Promise<void> }
): Promise<void> {
  const n = ++session.downloadCount;
  let name = safeFileName(download.suggestedFilename());
  if (session.downloadNames.has(name)) name = `${n}-${name}`;
  session.downloadNames.add(name);
  // Soft: a download we could not keep is information, not a verdict on the app.
  const dropped = (detail: string) => {
    session.actions.push(entry({ args: { file: name }, ok: false, detail, soft: true }));
    session.notices.push(`${detail}: ${name}`);
  };
  const entry = (rest: Pick<LoggedAction, "args" | "ok" | "detail" | "soft">): LoggedAction => ({
    timestamp: new Date().toISOString(),
    action: "ui_download",
    ...(session.currentStep ? { step: session.currentStep } : {}),
    ...rest,
  });
  if (n > session.limits.maxDownloads) {
    await download.cancel?.().catch(() => undefined);
    // One line for the first download over the limit; a hostile page must not also flood the log.
    if (n === session.limits.maxDownloads + 1) dropped(`Download limit reached (${session.limits.maxDownloads} per session), ignoring further downloads`);
    return;
  }
  try {
    const dir = path.join(session.reportsDir, "downloads", session.id);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    await download.saveAs(file);
    const { size } = await stat(file);
    if (!sessions.has(session.id)) return;
    if (size > session.limits.maxDownloadBytes) {
      await rm(file, { force: true });
      dropped("Download too large, discarded");
      return;
    }
    session.actions.push(entry({ args: { file: name, size, path: path.relative(session.reportsDir, file) }, ok: true }));
    session.notices.push(`Downloaded: ${name} (${size} bytes)`);
  } catch (err) {
    if (!sessions.has(session.id)) return;
    const message = err instanceof Error ? err.message : String(err);
    session.actions.push(entry({ args: { file: name }, ok: false, detail: message, soft: true }));
    session.notices.push(`Download failed: ${name} — ${message}`);
  }
}

/**
 * Watch a tab for browser-side problems a passing flow would otherwise hide:
 * console errors, uncaught exceptions, failed requests and HTTP >= 400 responses.
 * These are recorded for the report and ui_get_logs — they never touch session
 * status (FR-018). The MAX_PAGE_ISSUES cap is shared by all tabs.
 */
function attachIssueListeners(session: Session, page: Page): void {
  const record = (kind: PageIssue["kind"], text: string) => {
    const issues = session.issues;
    if (!issues) return;
    if (issues.length >= MAX_PAGE_ISSUES) {
      session.issuesTruncated = true;
      return;
    }
    issues.push({ timestamp: new Date().toISOString(), kind, text });
  };

  page.on("console", (msg) => {
    if (msg.type() === "error") record("console", msg.text());
    else if (msg.type() === "warning" && session.warnings.length < MAX_PAGE_ISSUES) {
      session.warnings.push({ timestamp: new Date().toISOString(), kind: "console", text: msg.text() });
    }
  });
  page.on("pageerror", (err) => record("pageerror", err.message));
  page.on("requestfailed", async (req) => {
    const reason = req.failure()?.errorText ?? "request failed";
    // A navigation that turned into a download is aborted by the browser (ERR_ABORTED), not broken.
    if (reason.includes("ERR_ABORTED") && req.isNavigationRequest() && (await becameDownload(req))) return;
    record("requestfailed", `${req.method()} ${redactUrl(req.url())} — ${reason}`);
  });
  // A 500 is a *successful* request to Playwright, so requestfailed never sees it.
  page.on("response", (res) => {
    if (res.status() >= 400) {
      record("httperror", `${res.status()} ${res.request().method()} ${redactUrl(res.url())}`);
    }
  });
}

/** True when the response to a navigation was an attachment or a raw byte stream, i.e. the browser downloads it. */
async function becameDownload(req: { response(): Promise<{ headers(): Record<string, string> } | null> }): Promise<boolean> {
  const headers = (await req.response().catch(() => null))?.headers() ?? {};
  return /^\s*attachment/i.test(headers["content-disposition"] ?? "") || /^\s*application\/octet-stream/i.test(headers["content-type"] ?? "");
}

export type LogsResult = { ok: true; lines: string[]; note?: string } | { ok: false; error: string };

/**
 * The session's captured browser problems, for ui_get_logs. `since: "last"` (the
 * default) returns only what arrived after the previous call. Repeats are grouped
 * (`×N`) and the output is capped at MAX_LOG_LINES. Bodies and headers are never
 * captured, so they cannot appear here.
 */
export function getSessionLogs(
  id: string,
  opts: { since?: "start" | "last"; level?: "error" | "warning" }
): LogsResult {
  const session = sessions.get(id);
  if (!session) return { ok: false, error: "No active session — call ui_start_session first" };
  const withWarnings = opts.level === "warning";
  const from = opts.since === "start" ? { issues: 0, warnings: 0 } : session.logCursor;
  const issues = session.issues ?? [];

  const entries = [
    ...issues.slice(from.issues).map((i) => ({ ts: i.timestamp, label: i.kind, text: i.text })),
    ...(withWarnings
      ? session.warnings.slice(from.warnings).map((w) => ({ ts: w.timestamp, label: "warning", text: w.text }))
      : []),
  ].sort((a, b) => a.ts.localeCompare(b.ts));
  session.logCursor.issues = issues.length;
  // Warnings the caller did not ask for stay unread, so a later level:"warning" call still gets them.
  if (withWarnings) session.logCursor.warnings = session.warnings.length;

  const counts = new Map<string, number>();
  for (const { label, text } of entries) {
    const line = `${label}: ${text.length > 300 ? `${text.slice(0, 300)}…` : text}`;
    counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  const all = [...counts].map(([line, n]) => (n > 1 ? `${line} ×${n}` : line));
  const notes: string[] = [];
  if (all.length > MAX_LOG_LINES) {
    notes.push(`Output truncated: showing the first ${MAX_LOG_LINES} of ${all.length} lines.`);
  }
  if (session.issuesTruncated) {
    notes.push(`Capture stopped after ${MAX_PAGE_ISSUES} issues; later ones were dropped.`);
  }
  return { ok: true, lines: all.slice(0, MAX_LOG_LINES), ...(notes.length > 0 ? { note: notes.join(" ") } : {}) };
}

/** Take (and clear) the one-shot notices waiting for the next tool response. */
export function takeNotices(id: string): string[] {
  const all = sessions.get(id)?.notices.splice(0) ?? [];
  if (all.length <= MAX_NOTICES_PER_RESPONSE) return all;
  return [...all.slice(0, MAX_NOTICES_PER_RESPONSE), `+${all.length - MAX_NOTICES_PER_RESPONSE} more notices`];
}

export interface TabInfo {
  index: number;
  url: string;
  title: string;
  current: boolean;
}

/** The session's open tabs (numbered from 1), or undefined if the session is unknown. */
export async function listTabs(id: string): Promise<TabInfo[] | undefined> {
  const session = sessions.get(id);
  if (!session) return undefined;
  return Promise.all(
    session.tabs.map(async (tab, i) => ({
      index: i + 1,
      url: tab.url(),
      title: await tab.title().catch(() => ""),
      current: tab === session.page,
    }))
  );
}

export type TabResult = { ok: true; message: string } | { ok: false; error: string };

function tabAt(session: Session, index: number | undefined): Page | string {
  if (index === undefined) return "index is required";
  const tab = Number.isInteger(index) ? session.tabs[index - 1] : undefined;
  return tab ?? `No tab ${index}; ${session.tabs.length} tab(s) open, numbered from 1`;
}

/** Make tab `index` the page every tool acts on. */
export async function switchTab(id: string, index: number | undefined): Promise<TabResult> {
  const session = sessions.get(id);
  if (!session) return { ok: false, error: "No active session — call ui_start_session first" };
  const tab = tabAt(session, index);
  if (typeof tab === "string") return { ok: false, error: tab };
  session.page = tab;
  return { ok: true, message: `Switched to tab ${index} (${redactUrl(tab.url())})` };
}

/** Close tab `index` (default: the current one); the current tab falls back to the previous one. */
export async function closeTab(id: string, index: number | undefined): Promise<TabResult> {
  const session = sessions.get(id);
  if (!session) return { ok: false, error: "No active session — call ui_start_session first" };
  if (session.tabs.length === 1) return { ok: false, error: "Cannot close the only open tab" };
  const tab = tabAt(session, index ?? session.tabs.indexOf(session.page) + 1);
  if (typeof tab === "string") return { ok: false, error: tab };
  const i = session.tabs.indexOf(tab);
  session.tabs.splice(i, 1);
  if (session.page === tab) session.page = session.tabs[Math.max(0, i - 1)];
  await tab.close().catch(() => undefined);
  return { ok: true, message: `Closed tab ${i + 1}; now on tab ${session.tabs.indexOf(session.page) + 1}` };
}

// --- T031: native dialogs (alert / confirm / prompt / beforeunload) -----------------
//
// A native dialog blocks the page until it is answered, and Playwright stalls the action
// that opened it (and any evaluate/screenshot) meanwhile. With no listener Playwright
// silently cancels every dialog, so `confirm()` was always false and the message was lost.
// Instead each page gets a listener that HOLDS an unanswered dialog open: the tool call
// that opened it returns at once ("waiting"), and the agent answers with ui_dialog.
// Decision D1 (2026-11-10). State is per Page so the legacy no-session page behaves the same.

export type DialogType = "alert" | "confirm" | "prompt" | "beforeunload";
export type DialogAnswer = "accept" | "dismiss";
export type DialogAnsweredBy = "agent" | "pre-set" | "timeout" | "session-end" | "auto";

/** How long a held dialog waits for the agent before it is answered automatically. Read per
 * dialog so it can be changed without a restart (tests, ops). */
function dialogTimeoutMs(): number {
  const ms = Number(process.env.DIALOG_TIMEOUT_MS);
  return Number.isFinite(ms) && ms > 0 ? ms : 120_000;
}

/** How long ui_dialog waits for the action that opened a dialog to finish once it is answered. */
const ACTION_AFTER_ANSWER_CAP_MS = 10_000;

interface PendingDialog {
  dialog: Dialog;
  type: DialogType;
  message: string;
  defaultValue: string;
  timer: ReturnType<typeof setTimeout>;
  /** When it was answered (by anyone); lets a late tool outcome tell "before" from "after" the answer. */
  answeredAt?: number;
}

/** A page-controlled dialog message, made safe to put in a reply: one JSON-quoted, truncated line. */
export function quoteDialogText(text: string): string {
  return JSON.stringify(truncate(text));
}

/** "a confirm dialog" / "an alert dialog". */
function aDialog(type: DialogType): string {
  return `${type === "alert" ? "an" : "a"} ${type} dialog`;
}

interface DialogState {
  log?: (entry: LoggedAction) => void;
  pending?: PendingDialog;
  /** One answer for the next dialog, set by ui_dialog when nothing is waiting. */
  preset?: { action: DialogAnswer; text?: string };
  /** Things the agent has not been told yet (e.g. a dialog the safety timeout dismissed). */
  notices: string[];
  /** Woken when a dialog is held, so a running tool call can stop waiting on its stalled action. */
  waiters: Array<() => void>;
  /** The tool call that opened the waiting dialog, still running; ui_dialog collects its result. */
  stalled?: Promise<unknown>;
  listener: (dialog: Dialog) => void;
}

const dialogStates = new WeakMap<Page, DialogState>();

async function settleDialog(
  state: DialogState,
  d: Pick<PendingDialog, "dialog" | "type" | "message"> & { answeredAt?: number; answer?: DialogAnswer },
  answer: DialogAnswer,
  text: string | undefined,
  answeredBy: DialogAnsweredBy
): Promise<void> {
  state.log?.({
    timestamp: new Date().toISOString(),
    action: "dialog",
    args: {
      type: d.type,
      message: d.message,
      answer,
      ...(text !== undefined && { text }),
      answeredBy,
    },
    ok: true,
  });
  d.answeredAt = Date.now();
  d.answer = answer;
  try {
    if (answer === "accept") await d.dialog.accept(text);
    else await d.dialog.dismiss();
  } catch {
    // The page closed or the dialog was already handled — nothing left to answer.
  }
}

async function expireDialog(state: DialogState): Promise<void> {
  const pending = state.pending;
  if (!pending) return;
  state.pending = undefined;
  state.stalled = undefined;
  const answer: DialogAnswer = pending.type === "alert" ? "accept" : "dismiss";
  state.notices.push(
    `The ${pending.type} dialog ${quoteDialogText(pending.message)} was left unanswered for ${dialogTimeoutMs() / 1000}s and was ${answer === "accept" ? "accepted" : "dismissed"} (timeout).`
  );
  await settleDialog(state, pending, answer, undefined, "timeout");
}

/**
 * Register the dialog listener on `page`. `log` receives one `dialog` action per answered
 * dialog (the session's action log); omit it for the legacy page, which has no report.
 * With `hold` false nobody can answer (REST), so a dialog is dismissed at once, as before T031.
 */
export function attachDialogHandler(page: Page, log?: (entry: LoggedAction) => void, hold = true): void {
  const state: DialogState = { log, notices: [], waiters: [], listener: () => undefined };
  state.listener = (dialog) => {
    const type = dialog.type() as DialogType;
    const message = dialog.message();
    const { preset } = state;
    if (preset) {
      state.preset = undefined;
      void settleDialog(state, { dialog, type, message }, preset.action, preset.text, "pre-set");
      return;
    }
    if (!hold) {
      void settleDialog(state, { dialog, type, message }, "dismiss", undefined, "auto");
      return;
    }
    const timer = setTimeout(() => void expireDialog(state), dialogTimeoutMs());
    timer.unref?.();
    state.pending = { dialog, type, message, defaultValue: dialog.defaultValue(), timer };
    for (const wake of state.waiters.splice(0)) wake();
  };
  dialogStates.set(page, state);
  page.on("dialog", state.listener);
}

function waitingText(p: PendingDialog): string {
  const dflt = p.type === "prompt" ? ` (default value ${quoteDialogText(p.defaultValue)})` : "";
  return `Browser is waiting on ${aDialog(p.type)}: ${quoteDialogText(p.message)}${dflt}. Answer with ui_dialog accept or dismiss (prompt: add text).`;
}

/** The refusal text for any tool call made while a dialog is waiting, or undefined when none is. */
export function waitingDialogText(page: Page | undefined): string | undefined {
  const pending = page && dialogStates.get(page)?.pending;
  if (!pending) return undefined;
  const text = aDialog(pending.type);
  return `${text[0].toUpperCase()}${text.slice(1)} is waiting: ${quoteDialogText(pending.message)} — answer it with ui_dialog first`;
}

/** Messages the agent has not seen yet (e.g. a timeout dismissal). Returned once, then cleared. */
export function takeDialogNotices(page: Page | undefined): string[] {
  const state = page && dialogStates.get(page);
  return state ? state.notices.splice(0) : [];
}

export type GuardedCall<T> = { kind: "done"; value: T } | { kind: "waiting"; text: string };

/** Handed to the running action; `abandoned` turns true if a dialog took over the call. */
export interface DialogCall {
  abandoned: boolean;
  /** The dialog that took the call over (set with `abandoned`). */
  dialog?: { type: DialogType; message: string; answeredAt?: number; answer?: DialogAnswer };
}

/** A Playwright error as one readable line: ANSI colour codes and the multi-line "Call log:" dropped. */
export function cleanError(raw: string | undefined): string {
  if (!raw) return "";
  // eslint-disable-next-line no-control-regex
  const plain = raw.replace(/\u001b\[[0-9;]*m/g, "");
  const head = plain.split(/\r?\n\s*Call log:/)[0];
  return head.split(/\r?\n/)[0].trim();
}

/** Tools whose own action is what opens a dialog: a click or key press that "timed out" did its job. */
const OPENER_TOOLS = new Set(["ui_click", "ui_press_key"]);

/**
 * True while the dialog that took `call` over has not been answered (or another one is
 * waiting): the page is blocked, so the call's timeout says nothing about the app. A
 * failure that settles after the answer is a real one and must stay hard.
 */
export function interruptedByDialog(page: Page | undefined, call: DialogCall | undefined): boolean {
  if (!call?.abandoned || !call.dialog) return false;
  const state = page && dialogStates.get(page);
  return call.dialog.answeredAt === undefined || Boolean(state && state.pending);
}

/**
 * Re-label a failed action entry whose call a dialog took over, before it is logged.
 * An opener (click, key press) that hit its timeout because its own dialog blocked the page
 * is `ok`, noting the dialog; anything else becomes a soft "outcome unknown". Entries that
 * succeeded, or settled after the answer, are returned unchanged.
 */
export function applyDialogInterruption(page: Page | undefined, call: DialogCall | undefined, entry: LoggedAction): LoggedAction {
  if (entry.ok || entry.soft || !call?.abandoned) return entry;
  // Dismissing a "Leave site?" prompt is a deliberate Stay: Playwright rejects the navigation
  // that raised it with ERR_ABORTED, which is the expected outcome, not a failure.
  if (call.dialog?.type === "beforeunload" && call.dialog.answer === "dismiss" && /ERR_ABORTED/.test(entry.detail ?? "")) {
    const { detail: _detail, ...rest } = entry;
    return { ...rest, ok: true, args: { ...entry.args, stayedOn: page?.url() ?? "" } };
  }
  const detail = cleanError(entry.detail) || undefined;
  if (!interruptedByDialog(page, call)) return { ...entry, detail };
  if (OPENER_TOOLS.has(entry.action) && /Timeout \d+ms exceeded/.test(detail ?? "")) {
    const { detail: _detail, ...rest } = entry;
    return { ...rest, ok: true, args: { ...entry.args, opensDialog: call!.dialog!.type } };
  }
  return { ...entry, soft: true, detail: `Interrupted by a native dialog; outcome unknown (${detail ?? "no detail"})` };
}

/**
 * Run `run`, but stop waiting on it the moment a dialog is held open: the page is blocked
 * until the dialog is answered, so `run` would only finish after its own timeout. The
 * unfinished call is kept for ui_dialog; its late failure is swallowed here (the caller
 * reads `call.abandoned` to decide what a failure after abandonment means).
 * `carry` replaces the kept promise (used when ui_dialog itself is interrupted).
 */
export async function raceDialog<T>(
  page: Page | undefined,
  run: (call: DialogCall) => Promise<T>,
  carry?: Promise<unknown>
): Promise<GuardedCall<T>> {
  const call: DialogCall = { abandoned: false };
  const state = page && dialogStates.get(page);
  if (!state) return { kind: "done", value: await run(call) };
  // A dialog is already held (opened in the gap before this call): do not start the action.
  if (state.pending) {
    if (carry) state.stalled = carry;
    return { kind: "waiting", text: waitingText(state.pending) };
  }

  let wake!: () => void;
  const opened = new Promise<void>((resolve) => {
    wake = resolve;
    state.waiters.push(resolve);
  });
  const action = run(call);
  action.catch(() => undefined);
  try {
    const winner = await Promise.race([
      action.then((value) => ({ done: true as const, value })),
      opened.then(() => ({ done: false as const })),
    ]);
    if (winner.done) return { kind: "done", value: winner.value };
    call.abandoned = true;
    call.dialog = state.pending;
    state.stalled = carry ?? action;
    return { kind: "waiting", text: waitingText(state.pending!) };
  } finally {
    const at = state.waiters.indexOf(wake);
    if (at >= 0) state.waiters.splice(at, 1);
  }
}

export interface AnswerOutcome {
  /** True when nothing was waiting and the answer was stored for the next dialog. */
  preset: boolean;
  type?: DialogType;
  message?: string;
  /** What the interrupted tool call returned once the dialog was answered. */
  result?: unknown;
  /** The interrupted call had not finished within the cap; check the page. */
  stillRunning?: boolean;
}

/**
 * Answer the waiting dialog and collect the outcome of the call that opened it. With none
 * waiting, store the answer for the next dialog instead (one slot; replaced if set again).
 * If answering lets the page run into a second dialog, that one is reported as waiting.
 */
export async function answerDialog(
  page: Page,
  action: DialogAnswer,
  text?: string
): Promise<GuardedCall<AnswerOutcome>> {
  const state = dialogStates.get(page);
  if (!state) return { kind: "done", value: { preset: false } };
  const pending = state.pending;
  if (!pending) {
    state.preset = { action, ...(text !== undefined && { text }) };
    return { kind: "done", value: { preset: true } };
  }
  clearTimeout(pending.timer);
  state.pending = undefined;
  const stalled = state.stalled;
  state.stalled = undefined;
  await settleDialog(state, pending, action, text, "agent");
  const base = { preset: false, type: pending.type, message: pending.message };
  if (!stalled) return { kind: "done", value: base };

  let capTimer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await raceDialog(
    page,
    () =>
      Promise.race([
        stalled.then((result) => ({ result, stillRunning: false })),
        new Promise<{ result?: undefined; stillRunning: true }>((resolve) => {
          capTimer = setTimeout(() => resolve({ result: undefined, stillRunning: true }), ACTION_AFTER_ANSWER_CAP_MS);
        }),
      ]),
    stalled
  );
  clearTimeout(capTimer);
  if (outcome.kind === "waiting") return outcome;
  return { kind: "done", value: { ...base, ...outcome.value } };
}

/** Answer anything still waiting and stop listening — before the page/context is closed. */
async function releaseDialog(page: Page): Promise<void> {
  const state = dialogStates.get(page);
  if (!state) return;
  page.off("dialog", state.listener);
  const pending = state.pending;
  state.pending = undefined;
  state.stalled = undefined;
  state.preset = undefined;
  if (pending) {
    clearTimeout(pending.timer);
    await settleDialog(state, pending, "dismiss", undefined, "session-end");
  }
}

/** Set the intent label subsequent actions belong to (FR-016). */
export function setCurrentStep(id: string, label: string): void {
  const session = sessions.get(id);
  if (!session) return;
  session.currentStep = label;
}

/** The label to stamp on the next recorded action, if any. */
export function getCurrentStep(id: string): string | undefined {
  return sessions.get(id)?.currentStep;
}

/**
 * The idle timer fired. Leaving the registry is synchronous, so a racing
 * `endSession` and this path cannot both take the session: whichever deletes first
 * owns the record. The browser is closed even if `onIdle` fails.
 */
async function closeIdleSession(id: string): Promise<void> {
  const session = sessions.get(id);
  if (!session || session.inFlight > 0) return;
  sessions.delete(id);
  await Promise.all(session.tabs.map((tab) => releaseDialog(tab)));
  session.status = "timed_out";
  session.endedAt = new Date().toISOString();
  session.actions.push({
    timestamp: session.endedAt,
    action: "session_idle_timeout",
    ok: true,
    detail: `Closed after ${formatIdle(session.idleMs)} idle`,
  });
  const closing = closeBrowser(session);
  // A recorded session's clip is only finished (and `videoPath` set) once the context has closed, so
  // only it waits; any other session reports while the browser is still closing, as before.
  if (session.video) await closing;
  try {
    await session.onIdle?.(toRecord(session));
  } catch (err) {
    console.error(`[session ${id}] idle cleanup failed:`, err);
  }
  await closing;
}

async function closeBrowser(session: Session): Promise<void> {
  await session.context.close().catch(() => undefined);
  await saveVideo(session);
  await session.browser.close().catch(() => undefined);
}

/**
 * After the context is closed Playwright has finished the clip. Keep the first tab's clip as
 * `videos/<id>/<id>.webm` (the name `ui_compare_gif` looks up) and drop the other tabs' clips.
 */
async function saveVideo(session: Session): Promise<void> {
  if (!session.video) return;
  try {
    const clip = clipPathForSession(session.reportsDir, session.id);
    const written = await session.video.path();
    if (written !== clip) await rename(written, clip);
    if ((await stat(clip)).size > 0) session.videoPath = clip;
    else await rm(clip, { force: true });
    for (const name of await readdir(path.dirname(clip))) {
      if (path.join(path.dirname(clip), name) !== clip) await rm(path.join(path.dirname(clip), name), { force: true });
    }
  } catch {
    // No clip (the page never rendered a frame): the session has no video, which is not an error.
  }
}

/** Returns the live Playwright page for a session, or undefined if unknown/ended. */
export function getSessionPage(id: string): Page | undefined {
  return sessions.get(id)?.page;
}

export function isSessionActive(id: string): boolean {
  return sessions.has(id);
}

/** Append a logged action to the session's in-memory action list. */
export function logAction(id: string, action: LoggedAction): void {
  sessions.get(id)?.actions.push(action);
}

/**
 * Reserve one auto-failure screenshot against the session's budget. Returns false
 * once the budget is spent, and flags the record so the report can say so.
 */
export function claimFailureScreenshot(
  id: string,
  budget: number = DEFAULT_FAILURE_SCREENSHOT_BUDGET
): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  const taken = session.failureScreenshotCount ?? 0;
  if (taken >= budget) {
    session.screenshotBudgetReached = true;
    return false;
  }
  session.failureScreenshotCount = taken + 1;
  return true;
}

/** Mark a session failed (first failing step wins — status only moves running -> failed). */
export function markFailed(id: string, failureScreenshot?: string): void {
  const session = sessions.get(id);
  if (!session) return;
  session.status = "failed";
  if (failureScreenshot) session.failureScreenshot = failureScreenshot;
}

/**
 * End a session: closes its browser resources, cancels the timeout, and
 * returns the final record (status defaults to "passed" unless a step
 * already marked it "failed").
 */
export async function endSession(id: string): Promise<SessionRecord | undefined> {
  const session = sessions.get(id);
  if (!session) return undefined;
  sessions.delete(id);
  clearTimeout(session.timeoutHandle);
  if (session.status === "running") session.status = "passed";
  session.endedAt = new Date().toISOString();
  await Promise.all(session.tabs.map((tab) => releaseDialog(tab)));
  await closeBrowser(session);
  return toRecord(session);
}

function toRecord(session: Session): SessionRecord {
  const {
    video: _v,
    browser: _b,
    context: _c,
    page: _p,
    tabs: _tabs,
    reportsDir: _rd,
    notices: _n,
    warnings: _w,
    logCursor: _lc,
    downloadCount: _dc,
    downloadNames: _dn,
    limits: _lim,
    holdDialogs: _hd,
    timeoutHandle: _t,
    idleMs: _i,
    onIdle: _o,
    inFlight: _f,
    currentStep: _s,
    ...record
  } = session;
  return { ...record, actions: [...record.actions], issues: [...(record.issues ?? [])] };
}
