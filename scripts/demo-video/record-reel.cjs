#!/usr/bin/env node
/**
 * Vertical 9:16 reel (1080×1920) of the MentorAIze flow — muted by default.
 *
 * Same pipeline as record.cjs (real app + mock-api.cjs, Playwright input, CDP screencast → ffmpeg), but:
 *   • the desktop app renders at 800 CSS px wide inside a 1000px "band", so text is large after zoom,
 *   • the camera follows the field being filled, scenes are jump-cut (no sidebar navigation),
 *   • the visitor step runs the real public chat page at 360px inside a phone frame, with a touch indicator.
 *
 * Usage (from repo root, servers as in record.cjs; faster streaming suits a reel):
 *   MOCK_TTFT_MS=500 MOCK_TOKEN_MS=24 node scripts/demo-video/mock-api.cjs &
 *   npx next start -p 3000 &
 *   node scripts/demo-video/record-reel.cjs        # → demo-video/mentoraize-reel.mp4
 *
 * Env: APP_URL, API_URL, DISPLAY_HOST, OUT, FPS (default 60),
 *      CLICK_SOUND (desktop button clicks), TAP_SOUND (phone button taps; falls back to CLICK_SOUND),
 *      CLICK_VOLUME (default 0.8), TAP_VOLUME (default 0.7). Opt-in: the reel is silent without them.
 *      Only buttons/links/switches make a sound — focusing a text field is silent.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { execFileSync } = require("child_process");

const APP = process.env.APP_URL || "http://localhost:3000";
const API = process.env.API_URL || "http://localhost:8787";
const ROOT = path.resolve(__dirname, "../..");
const OUT = path.resolve(process.env.OUT || path.join(ROOT, "demo-video/mentoraize-reel.mp4"));
const FPS = Number(process.env.FPS || 60);
const CLICK_SOUND = process.env.CLICK_SOUND || "";
const CLICK_VOLUME = Number(process.env.CLICK_VOLUME || 0.8);
const TAP_SOUND = process.env.TAP_SOUND || CLICK_SOUND;
const TAP_VOLUME = Number(process.env.TAP_VOLUME || 0.7);
const FRAMES = fs.mkdtempSync(path.join(os.tmpdir(), "mentoraize-reel-"));
const SHARE_PATH = "/chat/nova-7f3a9c";
const MAIN_X = 528; // centre of the desk's main column (sidebar 256px, content 280..776 at 800px width)
const Z = 1.58;     // camera zoom that frames exactly the main column → ~2× total scale, ~28px body text

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

(async () => {
  await fetch(`${API}/__reset`, { method: "POST" });

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1080, height: 1920 }, deviceScaleFactor: 1 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: APP });
  const page = await context.newPage();
  const stageHtml = fs.readFileSync(path.join(__dirname, "stage-reel.html"), "utf8");
  await page.route(`${APP}/__reel*`, (route) => route.fulfill({ contentType: "text/html", body: stageHtml }));
  await page.goto(`${APP}/__reel?host=${encodeURIComponent(process.env.DISPLAY_HOST || new URL(APP).host)}`);
  await page.evaluate(() => localStorage.setItem("access_token", "demo.reel")); // same origin → skip the login scene
  await page.evaluate(() => document.fonts.ready);

  const demo = (fn, ...args) => page.evaluate(([fn, args]) => window.demo[fn](...args), [fn, args]);
  let active = "desk";
  const fr = () => page.frameLocator(`#${active}`);
  const use = async (which) => { active = which; await demo("setActive", which); };

  // ───────────────────────────── primitives ─────────────────────────────
  async function rectOf(locator) {
    await locator.waitFor({ state: "visible", timeout: 15000 });
    return locator.evaluate((el) => {
      const r = el.getBoundingClientRect();
      const kind = el.closest("a,button,[role=button],[role=switch],label[for]") ? "pointer"
        : el.matches("input,textarea") ? "text" : "arrow";
      return { x: r.x, y: r.y, w: r.width, h: r.height, kind };
    });
  }
  async function moveTo(locator, { ox = 0.5, oy = 0.5 } = {}) {
    const b = await rectOf(locator);
    const x = b.x + b.w * ox + rand(-3, 3), y = b.y + b.h * oy + rand(-2, 2);
    const [cx, cy] = await demo("cursorAppPos");
    const dur = Math.min(700, Math.max(300, 220 + Math.hypot(x - cx, y - cy) * 0.7));
    await demo("moveCursor", x, y, dur);
    await demo("setCursorKind", b.kind);
    const [sx, sy] = await demo("cursorStagePos");
    await page.mouse.move(sx, sy);
    return b;
  }
  const clicks = [];
  async function click(locator, opts = {}) {
    const target = await moveTo(locator, opts);
    await sleep(rand(70, 120));
    await demo("press", true);
    if (target.kind === "pointer") clicks.push({ t: Date.now() / 1000, sound: active === "phone" ? "tap" : "click" });
    await page.mouse.down();
    await sleep(rand(50, 80));
    await page.mouse.up();
    await demo("press", false);
    await sleep(opts.after ?? 160);
  }
  async function type(text, { min = 14, max = 30 } = {}) {
    for (const ch of text) {
      await page.keyboard.type(ch);
      await sleep(ch === " " ? rand(min, max) * 1.3 : rand(min, max));
    }
  }
  async function follow(locator, z = Z, dur = 600) {          // camera follows the element being worked on
    const b = await rectOf(locator);
    await demo("camera", MAIN_X, b.y + b.h / 2, z, dur);
    await sleep(dur);
  }
  async function cut(step, text, setup) {                      // jump cut: fade band, swap page + camera, fade in
    await demo("band", false);
    await demo("caption", step, text);
    await sleep(220);
    await setup();
    await sleep(120);
    await demo("band", true);
    await sleep(240);
  }
  const waitIdle = (sel) => fr().locator(`${sel}:not([disabled])`).waitFor({ timeout: 20000 });
  const INPUT = "input[placeholder^='Type a message']";

  // ───────────────────────────── screencast ─────────────────────────────
  const cdp = await context.newCDPSession(page);
  const frames = [], writes = [];
  cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
    cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
    const file = path.join(FRAMES, `f${String(frames.length).padStart(6, "0")}.jpg`);
    frames.push({ file, t: metadata.timestamp });
    writes.push(fs.promises.writeFile(file, Buffer.from(data, "base64")));
  });

  await demo("navigate", "desk", "/dashboard");
  await fr().getByText("Get started by creating your chatbot").waitFor({ timeout: 20000 });
  await demo("placeCursor", 600, 620);

  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92, maxWidth: 1080, maxHeight: 1920, everyNthFrame: 1 });
  const castStart = Date.now() / 1000, t0 = Date.now();
  const mark = (l) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(5)}s  ${l}`);

  // ── intro ──
  mark("intro");
  await sleep(150);
  await demo("play", "intro");
  await sleep(1650);
  await demo("show", "intro", false);

  // ── 01 create ──
  mark("create");
  await demo("caption", "01", "Create your AI mentor");
  await sleep(450);
  await demo("showCursor", true);
  await click(fr().getByRole("button", { name: "Create Your Chatbot" }), { after: 0 });
  await fr().getByText("Create Your AI Chatbot").waitFor();
  await follow(fr().locator("form"));                           // whole form fits one zoomed frame
  await click(fr().locator("#name"));
  await type("Nova — Career Mentor", { min: 18, max: 32 });
  await click(fr().locator("#tone"));
  await type("Warm, direct & encouraging", { min: 7, max: 14 });
  await click(fr().locator("#expertise"));
  await type("Interviews, Resumes, Salary negotiation", { min: 5, max: 11 });
  await click(fr().locator("#style"));
  await type("Short, actionable steps + a follow-up question", { min: 4, max: 9 });
  await click(fr().getByRole("button", { name: "Create Chatbot" }), { after: 0 });
  await fr().getByText("Chatbot Settings").waitFor({ timeout: 15000 });
  await demo("camera", 560, 200, 1.3, 600);                    // pull back: new title + "Chatbot created!" toast
  await sleep(1100);

  // ── 02 knowledge ──
  mark("knowledge");
  await cut("02", "Train it on your content", async () => {
    await demo("navigate", "desk", "/knowledge/documents");
    await fr().getByRole("button", { name: "Upload Document" }).waitFor();
    await demo("camera", MAIN_X, 230, Z, 0);
    await demo("placeCursor", 600, 420);
  });
  const chooser = page.waitForEvent("filechooser");
  await click(fr().getByRole("button", { name: "Upload Document" }), { after: 0 });
  await (await chooser).setFiles({ name: "Interview-Playbook-2026.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n") });
  await fr().getByText("Interview-Playbook-2026.pdf").waitFor({ timeout: 15000 });
  await sleep(1100);

  // ── 03 test ──
  mark("test");
  await cut("03", "Test it instantly", async () => {
    await demo("navigate", "desk", "/chatbot/preview");
    await fr().locator(INPUT).waitFor();
    await demo("camera", MAIN_X, 560, Z, 0);
    await demo("placeCursor", 640, 520);
  });
  await click(fr().locator(INPUT));
  await type("How do I answer “Tell me about yourself”?", { min: 10, max: 20 });
  await page.keyboard.press("Enter");
  await demo("setCursorKind", "arrow");
  await demo("camera", MAIN_X, 250, Z, 800);                   // pan up to where the answer streams in
  await demo("moveCursor", 720, 470, 700);
  await waitIdle(INPUT);
  await sleep(1000);

  // ── 04 share ──
  mark("share");
  await cut("04", "Share it with one link", async () => {
    await demo("navigate", "desk", "/share");
    await fr().locator("#share-toggle").waitFor();
    await demo("camera", MAIN_X, 300, Z, 0);
    await demo("placeCursor", 520, 420);
  });
  await click(fr().locator("#share-toggle"), { after: 0 });
  await fr().getByText("Shareable Link").waitFor();
  await demo("navigate", "phone", SHARE_PATH);                 // preload the visitor's phone while we're here
  await sleep(350);
  await click(fr().locator("code + button"), { after: 900 });  // copy → "Link copied!"

  // ── 05 phone ──
  mark("phone");
  await demo("showCursor", false);
  await demo("band", false);
  await demo("caption", "05", "Your audience chats on mobile");
  await use("phone");
  await page.frameLocator("#phone").getByText("How can I help you today?", { exact: false }).waitFor({ timeout: 15000 });
  await demo("placeCursor", 250, 520);
  await demo("setCursorKind", "touch");
  await sleep(250);
  await demo("phone", true);
  await sleep(650);
  await demo("showCursor", true);
  await click(fr().locator(INPUT), { after: 120 });
  await type("Salary call tomorrow. What do I say first?", { min: 10, max: 20 });
  await click(fr().locator(`${INPUT} + button`), { after: 120 }); // tap send
  await demo("showCursor", false);                              // finger lifts: touch indicator goes away
  await waitIdle(INPUT);
  await sleep(1100);

  // ── 06 analytics ──
  mark("analytics");
  await fetch(`${API}/__phase/week`, { method: "POST" });
  await demo("showCursor", false);
  await demo("phone", false);
  await use("desk");
  await demo("caption", "06", "See every conversation");
  await demo("navigate", "desk", "/analytics");
  await fr().getByText("1036").waitFor({ timeout: 15000 });
  await demo("camera", MAIN_X, 310, 1.4, 0);
  await sleep(150);
  await demo("band", true);
  await sleep(300);
  await demo("camera", MAIN_X, 380, Z, 2600);                  // slow push-in, ends with stat cards at the top edge
  await sleep(2600);

  // ── outro ──
  mark("outro");
  await demo("hideCaption");
  await demo("setOutro", `
    <div class="brand rise">Mentor<span>AI</span>ze</div>
    <p class="rise d1">Train an AI mentor<br />on your own content.</p>
    <div class="pill rise d2">Coming soon</div>`);
  await demo("show", "outro", true);
  await sleep(2600);

  const stageScrolls = await page.evaluate(() => window.__stageScrolls);
  await cdp.send("Page.stopScreencast");
  await Promise.all(writes);
  await browser.close();
  mark(`captured ${frames.length} frames`);

  // ───────────────────────────── encode ─────────────────────────────
  const lines = [];
  for (let i = 0; i < frames.length; i++) {
    const dur = i < frames.length - 1 ? frames[i + 1].t - frames[i].t : 0.5;
    lines.push(`file '${frames[i].file}'`, `duration ${Math.max(dur, 0.001).toFixed(6)}`);
  }
  lines.push(`file '${frames[frames.length - 1].file}'`);
  const list = path.join(FRAMES, "frames.txt");
  fs.writeFileSync(list, lines.join("\n"));
  fs.mkdirSync(path.dirname(OUT), { recursive: true });

  const origin = Math.abs(frames[0].t - castStart) < 5 ? frames[0].t : castStart;
  const videoDur = (frames[frames.length - 1].t - frames[0].t + 0.5).toFixed(3);
  const args = ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", list];
  // Sound track: each event snaps to the first frame at/after it (where the press is painted), and uses the
  // sample for where it happened — mouse click on the desktop, tap on the phone. Rendered to its own WAV,
  // then muxed (ffmpeg 6.1 truncates audio chains that share a -filter_complex with the video).
  const sounds = { click: { file: CLICK_SOUND, vol: CLICK_VOLUME }, tap: { file: TAP_SOUND, vol: TAP_VOLUME } };
  const events = clicks
    .map((c) => ({ ...c, at: (frames.find((f) => f.t >= c.t) || { t: c.t }).t - origin }))
    .filter((e) => e.at >= 0 && sounds[e.sound].file && fs.existsSync(sounds[e.sound].file));
  if (events.length) {
    const inputs = [], chains = [], mixIn = [];
    for (const [name, { file, vol }] of Object.entries(sounds)) {
      const evs = events.filter((e) => e.sound === name);
      if (!evs.length) continue;
      const idx = inputs.push(file) - 1;
      chains.push(`[${idx}:a]silenceremove=start_periods=1:start_threshold=-45dB,volume=${vol},` +
        `aformat=sample_rates=48000:channel_layouts=stereo,asplit=${evs.length}${evs.map((_, i) => `[${name}${i}]`).join("")}`);
      evs.forEach((e, i) => {
        chains.push(`[${name}${i}]adelay=delays=${Math.round(e.at * 1000)}:all=1[${name}d${i}]`);
        mixIn.push(`[${name}d${i}]`);
      });
    }
    const track = path.join(FRAMES, "sfx.wav");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...inputs.flatMap((f) => ["-i", f]), "-filter_complex",
      `${chains.join(";")};${mixIn.join("")}amix=inputs=${mixIn.length}:duration=longest:normalize=0,apad=whole_dur=${videoDur}[a]`,
      "-map", "[a]", "-t", videoDur, track], { stdio: "inherit" });
    args.push("-i", track, "-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "192k", "-t", videoDur);
    const count = (n) => events.filter((e) => e.sound === n).length;
    console.log(`  audio: ${count("click")} clicks (${path.basename(CLICK_SOUND)}), ${count("tap")} taps (${path.basename(TAP_SOUND)})`);
  }
  args.push("-vf", `fps=${FPS},format=yuv420p`, "-c:v", "libx264", "-preset", "slow", "-crf", "17",
            "-profile:v", "high", "-level", "4.2", "-movflags", "+faststart", OUT);
  execFileSync("ffmpeg", args, { stdio: "inherit" });

  console.log(`\n✔ ${OUT}\n  ${videoDur}s, ${frames.length} source frames · stage scroll events: ${stageScrolls}`);
})()
  .catch((err) => { console.error(err); process.exitCode = 1; })
  .finally(() => fs.rmSync(FRAMES, { recursive: true, force: true }));
