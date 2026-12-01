#!/usr/bin/env node
/**
 * Records a polished product walkthrough of the MentorAIze frontend → MP4 (1920×1080, H.264).
 *
 * How it works
 *   • The real Next.js app runs against scripts/demo-video/mock-api.cjs (streams SSE like the real backend).
 *   • A "stage" page (stage.html) wraps the app in a browser-window frame with a camera layer (zooms),
 *     a rendered cursor, step captions and intro/outro cards.
 *   • Playwright drives the app with real mouse + keyboard input; frames are captured via CDP
 *     Page.startScreencast with timestamps, then ffmpeg rebuilds exact timing into constant-fps video.
 *
 * Usage (from repo root)
 *   NEXT_PUBLIC_API_URL=http://localhost:8787 npm run build
 *   node scripts/demo-video/mock-api.cjs &          # :8787
 *   npx next start -p 3000 &                        # :3000
 *   node scripts/demo-video/record.cjs              # → demo-video/mentoraize-demo.mp4
 *
 * Env: APP_URL (default http://localhost:3000), API_URL (default http://localhost:8787),
 *      DISPLAY_HOST (host shown in the fake URL bar), OUT (output mp4 path), FPS (default 60),
 *      CLICK_SOUND (audio played on every mouse click; default demo-video/click.mp3 if present, else silent),
 *      CLICK_VOLUME (default 0.8)
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const APP = process.env.APP_URL || "http://localhost:3000";
const API = process.env.API_URL || "http://localhost:8787";
const ROOT = path.resolve(__dirname, "../..");
const OUT = path.resolve(process.env.OUT || path.join(ROOT, "demo-video/mentoraize-demo.mp4"));
const FPS = Number(process.env.FPS || 60);
const CLICK_SOUND = process.env.CLICK_SOUND || path.join(ROOT, "demo-video/click.mp3");
const CLICK_VOLUME = Number(process.env.CLICK_VOLUME || 0.8);
const FRAMES = fs.mkdtempSync(path.join(os.tmpdir(), "mentoraize-frames-"));
const SHARE_PATH = "/chat/nova-7f3a9c";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

(async () => {
  await fetch(`${API}/__reset`, { method: "POST" });

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: APP });
  const page = await context.newPage();

  const stageHtml = fs.readFileSync(path.join(__dirname, "stage.html"), "utf8");
  await page.route(`${APP}/__stage*`, (route) => route.fulfill({ contentType: "text/html", body: stageHtml }));

  const host = process.env.DISPLAY_HOST || new URL(APP).host;
  await page.goto(`${APP}/__stage?host=${encodeURIComponent(host)}`);
  await page.evaluate(() => document.fonts.ready);

  const app = page.frameLocator("#app");
  const demo = (fn, ...args) => page.evaluate(([fn, args]) => window.demo[fn](...args), [fn, args]);

  // ───────────────────────────── primitives ─────────────────────────────
  async function rectOf(locator) {
    await locator.waitFor({ state: "visible", timeout: 15000 });
    return locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const kind = el.closest("a,button,[role=button],[role=switch],[role=tab],label[for]")
        ? "pointer"
        : el.matches("input,textarea,[contenteditable]") ? "text" : "arrow";
      return { x: r.x, y: r.y, w: r.width, h: r.height, kind };
    });
  }

  async function moveTo(locator, { ox = 0.5, oy = 0.5, speed = 1 } = {}) {
    const b = await rectOf(locator);
    const x = b.x + b.w * ox + rand(-4, 4), y = b.y + b.h * oy + rand(-2, 2);
    const [cx, cy] = await demo("cursorAppPos");
    const dist = Math.hypot(x - cx, y - cy);
    const dur = Math.min(850, Math.max(340, 240 + dist * 0.7)) / speed;  // Fitts-ish
    await demo("moveCursor", x, y, dur);
    await demo("setCursorKind", b.kind);
    const [sx, sy] = await demo("cursorStagePos");
    await page.mouse.move(sx, sy);                                         // real hover state
    return b;
  }

  async function click(locator, opts = {}) {
    const target = await moveTo(locator, opts);
    await sleep(rand(90, 160));
    await demo("press", true);
    // sound only for buttons/links/switches (hand cursor) — not for focusing text fields
    if ((opts.sound ?? target.kind === "pointer")) clicks.push(Date.now() / 1000); // wall clock = screencast clock
    await page.mouse.down();
    await sleep(rand(60, 90));
    await page.mouse.up();
    await demo("press", false);
    await sleep(opts.after ?? 220);
  }

  async function type(text, { min = 16, max = 34 } = {}) {
    for (const ch of text) {
      await page.keyboard.type(ch);
      await sleep(ch === " " ? rand(min, max) * 1.4 : rand(min, max));
    }
  }

  async function zoomOn(locator, z, { dx = 0, dy = 0, dur = 1100 } = {}) {
    const b = await rectOf(locator);
    await demo("zoom", b.x + b.w / 2 + dx, b.y + b.h / 2 + dy, z, dur);
    await sleep(dur);
  }
  async function zoomAt(x, y, z, dur = 1100) { await demo("zoom", x, y, z, dur); await sleep(dur); }
  async function zoomOut(dur = 1000) { await demo("zoom", 0, 0, 1, dur); await sleep(dur); }

  const sidebar = (name) => app.locator("aside nav a", { hasText: name });

  // ───────────────────────────── screencast ─────────────────────────────
  const cdp = await context.newCDPSession(page);
  const frames = [];
  const clicks = [];
  const writes = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    const file = path.join(FRAMES, `f${String(frames.length).padStart(6, "0")}.jpg`);
    frames.push({ file, t: metadata.timestamp });
    writes.push(fs.promises.writeFile(file, Buffer.from(data, "base64")));
  });

  // preload the login page behind the intro card
  await demo("setTabs", [{ id: "app", title: "MentorAIze", active: true }]);
  await demo("navigate", "/login");
  await app.locator("#email").waitFor();
  await demo("placeCursor", 700, 560);

  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
  const castStart = Date.now() / 1000;
  const t0 = Date.now();
  const mark = (label) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s  ${label}`);

  // ───────────────────────────── 0 · intro ─────────────────────────────
  mark("intro");
  await sleep(250);
  await demo("play", "intro");
  await sleep(2900);
  await demo("show", "intro", false);
  await sleep(500);

  // ───────────────────────────── 1 · sign in ─────────────────────────────
  mark("login");
  await demo("caption", "1 / 6", "Sign in to your creator dashboard");
  await demo("showCursor", true);
  await zoomOn(app.locator("form"), 1.4, { dy: -30, dur: 1000 });
  await click(app.locator("#email"), { sound: true });   // opening steps: every click is audible
  await type("sara@example.com");
  await click(app.locator("#password"), { after: 120, sound: true });
  await type("mentor2026", { min: 24, max: 45 });
  await sleep(150);
  await click(app.getByRole("button", { name: "Sign In" }), { after: 0 });
  await demo("zoom", 0, 0, 1, 1000);
  await app.getByText("Get started by creating your chatbot").waitFor({ timeout: 15000 });
  await sleep(450);

  // ───────────────────────────── 2 · create mentor ─────────────────────────────
  mark("create");
  await demo("caption", "2 / 6", "Create your AI mentor in seconds");
  await click(app.getByRole("button", { name: "Create Your Chatbot" }), { after: 0 });
  await app.getByText("Create Your AI Chatbot").waitFor();
  await sleep(150);
  await zoomOn(app.locator("form"), 1.38, { dy: -36 });
  await click(app.locator("#name"), { sound: true });
  await type("Nova — Career Mentor");
  await click(app.locator("#tone"), { sound: true });
  await type("Warm, direct & encouraging", { min: 14, max: 30 });
  await click(app.locator("#expertise"), { sound: true });
  await type("Interviews, Resumes, Salary negotiation", { min: 12, max: 26 });
  await click(app.locator("#style"), { sound: true });
  await type("Short, actionable steps + one follow-up question", { min: 10, max: 22 });
  await sleep(200);
  await click(app.getByRole("button", { name: "Create Chatbot" }), { after: 0 });
  await app.getByText("Chatbot Settings").waitFor({ timeout: 15000 });
  await sleep(700);
  await zoomOut();

  // ───────────────────────────── 3 · knowledge ─────────────────────────────
  mark("knowledge");
  await demo("caption", "3 / 6", "Train it on your own content");
  await click(sidebar("Knowledge Base"), { after: 0 });
  await app.getByText("YouTube Transcripts").waitFor();
  await sleep(600);
  await click(app.locator("a[href='/knowledge/documents']"), { after: 0 });
  await app.getByRole("button", { name: "Upload Document" }).waitFor();
  await sleep(250);
  const chooser = page.waitForEvent("filechooser");
  await click(app.getByRole("button", { name: "Upload Document" }), { after: 0 });
  await (await chooser).setFiles({
    name: "Interview-Playbook-2026.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from("%PDF-1.4\n% demo\n"),
  });
  await demo("zoom", 716, 200, 1.75, 1100);   // frame just the documents column
  await app.getByText("Interview-Playbook-2026.pdf").waitFor({ timeout: 15000 });
  await sleep(1400);
  await zoomOut();

  // ───────────────────────────── 4 · test bot ─────────────────────────────
  mark("test");
  await demo("caption", "4 / 6", "Test it — answers stream in real time");
  await click(sidebar("Test Bot"), { after: 0 });
  const input = app.locator("input[placeholder^='Type a message']");
  await input.waitFor();
  await sleep(300);
  await zoomAt(768, 395, 1.32);
  await click(input);
  await type("How do I answer “Tell me about yourself” in a PM interview?", { min: 12, max: 28 });
  await sleep(250);
  await page.keyboard.press("Enter");
  await demo("setCursorKind", "arrow");
  await demo("moveCursor", 1050, 520, 700);
  await sleep(600);
  await app.locator("input[placeholder^='Type a message']:not([disabled])").waitFor({ timeout: 20000 });
  await sleep(1300);
  await zoomOut();

  // ───────────────────────────── 5 · share ─────────────────────────────
  mark("share");
  await demo("caption", "5 / 6", "Share it with one link — or embed it anywhere");
  await click(sidebar("Share"), { after: 0 });
  await app.locator("#share-toggle").waitFor();
  await sleep(500);
  await click(app.locator("#share-toggle"), { after: 0 });
  await app.getByText("Shareable Link").waitFor();
  await sleep(300);
  await zoomAt(640, 320, 1.35);                 // link + embed + toast area
  await click(app.locator("code + button"), { after: 700 });
  const popup = context.waitForEvent("page");
  await click(app.locator(`a[href$='${SHARE_PATH}']`), { after: 0 });
  await (await popup).close();

  await demo("setTabs", [
    { id: "app", title: "MentorAIze" },
    { id: "share", title: "Nova — Career Mentor", fav: "N", active: true },
  ]);
  await demo("zoom", 0, 0, 1, 900);
  await demo("navigate", SHARE_PATH);
  await app.getByText("How can I help you today?", { exact: false }).waitFor({ timeout: 15000 });

  // ───────────────────────────── 5b · visitor chat ─────────────────────────────
  mark("visitor");
  await demo("caption", "5 / 6", "Your audience gets answers 24/7");
  await sleep(500);
  await zoomAt(640, 420, 1.2);
  const pub = app.locator("input[placeholder^='Type a message']");
  await click(pub);
  await type("I have a salary negotiation call tomorrow. What should I say first?", { min: 12, max: 26 });
  await sleep(200);
  await page.keyboard.press("Enter");
  await demo("setCursorKind", "arrow");
  await demo("moveCursor", 1010, 560, 700);
  await sleep(600);
  await app.locator("input[placeholder^='Type a message']:not([disabled])").waitFor({ timeout: 20000 });
  await sleep(1400);

  // ───────────────────────────── 6 · analytics (one week later) ─────────────────────────────
  mark("analytics");
  await demo("hideCaption");
  await demo("show", "interstitial", true);
  await sleep(700);
  await fetch(`${API}/__phase/week`, { method: "POST" });
  await demo("zoom", 0, 0, 1, 10);
  await demo("setTabs", [
    { id: "app", title: "MentorAIze", active: true },
    { id: "share", title: "Nova — Career Mentor", fav: "N" },
  ]);
  await demo("navigate", "/share");
  await app.getByText("Share Your Chatbot").waitFor({ timeout: 15000 });
  await demo("placeCursor", 600, 260);
  await sleep(900);
  await demo("show", "interstitial", false);
  await sleep(500);
  await demo("caption", "6 / 6", "Track every conversation & engagement");
  await click(sidebar("Analytics"), { after: 0 });
  await app.getByText("1036").waitFor({ timeout: 15000 });
  await sleep(600);
  await zoomAt(768, 300, 1.32);
  await moveTo(app.getByText("Chat Sessions (Last 7 Days)"), { ox: 0.9 });
  await sleep(2000);

  // ───────────────────────────── outro ─────────────────────────────
  mark("outro");
  await demo("showCursor", false);
  await demo("hideCaption");
  await demo("setOutro", `
    <div class="chip rise">Built for coaches, creators & educators</div>
    <h1 class="rise d1">Mentor<span class="ai">AI</span>ze</h1>
    <p class="rise d2">Your expertise. Available 24/7.</p>
    <div class="cta rise d3">Early access opening soon</div>`);
  await demo("show", "outro", true);
  await sleep(3500);

  const stageScrolls = await page.evaluate(() => window.__stageScrolls);
  await cdp.send("Page.stopScreencast");
  await Promise.all(writes);
  await browser.close();
  mark(`captured ${frames.length} frames`);

  // ───────────────────────────── encode ─────────────────────────────
  // concat demuxer with per-frame durations reproduces real timing; fps filter resamples to CFR.
  const lines = [];
  for (let i = 0; i < frames.length; i++) {
    const dur = i < frames.length - 1 ? frames[i + 1].t - frames[i].t : 0.5;
    lines.push(`file '${frames[i].file}'`, `duration ${Math.max(dur, 0.001).toFixed(6)}`);
  }
  lines.push(`file '${frames[frames.length - 1].file}'`);
  const list = path.join(FRAMES, "frames.txt");
  fs.writeFileSync(list, lines.join("\n"));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });

  // Screencast timestamps are wall-clock seconds; video t=0 is the first frame. Guard against a
  // different clock base (would show as a huge skew) by falling back to the screencast start time.
  const skew = frames[0].t - castStart;
  const origin = Math.abs(skew) < 5 ? frames[0].t : castStart;
  // Snap each click to the first captured frame at/after it: that's the frame where the ripple is first
  // painted (DOM update → next compositor frame), so the sound lands on the visual, not ~1–2 frames early.
  const clickTimes = clicks
    .map((c) => (frames.find((f) => f.t >= c) || { t: c }).t - origin)
    .filter((t) => t >= 0);
  const videoDur = (frames[frames.length - 1].t - frames[0].t + 0.5).toFixed(3); // matches concat list (last frame 0.5s)

  const withAudio = clickTimes.length > 0 && fs.existsSync(CLICK_SOUND);
  const args = ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list];
  if (withAudio) {
    // Pass 1 — click track as its own WAV: one copy of the sample per mouse-down. Leading silence is
    // trimmed so the transient lands on the ripple frame; copies are delayed to their timestamps, summed
    // without normalisation, then padded to exactly the video length.
    // (Kept out of the video's -filter_complex: ffmpeg 6.1 truncates this audio chain to ~20ms there.)
    const n = clickTimes.length;
    const taps = clickTimes.map((_, i) => `[c${i}]`).join("");
    const delays = clickTimes.map((t, i) => `[c${i}]adelay=delays=${Math.round(t * 1000)}:all=1[d${i}]`).join(";");
    const mix = clickTimes.map((_, i) => `[d${i}]`).join("");
    const track = path.join(FRAMES, "clicks.wav");
    execFileSync("ffmpeg", [
      "-y", "-loglevel", "error", "-i", CLICK_SOUND, "-filter_complex",
      `[0:a]silenceremove=start_periods=1:start_threshold=-45dB,volume=${CLICK_VOLUME},` +
        `aformat=sample_rates=48000:channel_layouts=stereo,asplit=${n}${taps};${delays};` +
        `${mix}amix=inputs=${n}:duration=longest:normalize=0,apad=whole_dur=${videoDur}[a]`,
      "-map", "[a]", "-t", videoDur, track,
    ], { stdio: "inherit" });
    // Pass 2 — mux it as a plain input next to the frames.
    args.push("-i", track, "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "192k", "-t", videoDur);
  }
  args.push("-vf", `fps=${FPS},format=yuv420p`,
            "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-profile:v", "high", "-level", "4.2",
            "-movflags", "+faststart", OUT);
  execFileSync("ffmpeg", args, { stdio: "inherit" });
  console.log(withAudio
    ? `  audio: ${clickTimes.length} clicks from ${path.basename(CLICK_SOUND)} (clock skew ${(skew * 1000).toFixed(0)}ms)`
    : "  audio: none");
  console.log(`  stage scroll events: ${stageScrolls}${stageScrolls ? "  ⚠ stage moved — expect visual jumps" : ""}`);

  const span = frames[frames.length - 1].t - frames[0].t;
  console.log(`\n✔ ${OUT}\n  ${span.toFixed(1)}s, ${frames.length} source frames (${(frames.length / span).toFixed(1)} fps avg)`);
})()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(FRAMES, { recursive: true, force: true }));
