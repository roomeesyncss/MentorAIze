#!/usr/bin/env node
/**
 * MentorAIze mock backend — zero dependencies.
 *
 * Implements the subset of the FastAPI contract the frontend calls (see src/lib/*.ts)
 * with in-memory state and *real* SSE token streaming, so the UI can be demoed and
 * recorded while the production backend is offline.
 *
 *   PORT=8787 node scripts/demo-video/mock-api.cjs
 *   NEXT_PUBLIC_API_URL=http://localhost:8787 npm run dev
 *
 * Control endpoints (used by the recorder):
 *   POST /__reset            → fresh state (no chatbot, no docs)
 *   POST /__phase/week       → populate analytics as if a week has passed
 */
const http = require("http");
const crypto = require("crypto");

const PORT = Number(process.env.PORT || 8787);
const SHARE_TOKEN = "nova-7f3a9c";
const SPLIT_CHUNKS = !!process.env.MOCK_SPLIT_CHUNKS;
const TTFT_MS = Number(process.env.MOCK_TTFT_MS || 850);   // time to first token
const TOKEN_MS = Number(process.env.MOCK_TOKEN_MS || 42);  // gap between tokens

const now = () => new Date().toISOString();
const uuid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (base, spread) => base + Math.round((Math.random() - 0.5) * 2 * spread);

// ───────────────────────────── state ─────────────────────────────
const USER = {
  id: 1,
  email: "sara@example.com",
  full_name: "Sara Ahmed",
  role: "user",
  is_active: true,
  created_at: "2026-11-02T09:14:00Z",
  last_login: now(),
};

let state;
function reset() {
  state = {
    chatbot: null,
    documents: [],
    notes: [],
    transcripts: [],
    websites: [],
    phase: "fresh", // fresh | week
  };
}
reset();

function weekAgo(daysBack) {
  const d = new Date();
  d.setDate(d.getDate() - daysBack);
  return d.toISOString().slice(0, 10);
}

const analytics = {
  overview() {
    if (state.phase !== "week")
      return { total_conversations: 0, total_messages: 0, unique_users: 0, avg_response_time_ms: 0 };
    return { total_conversations: 148, total_messages: 1036, unique_users: 97, avg_response_time_ms: 1300 };
  },
  usage() {
    const series = state.phase === "week" ? [9, 14, 17, 22, 19, 29, 38] : [0, 0, 0, 0, 0, 0, 0];
    return series.map((c, i) => ({ date: weekAgo(6 - i), conversations: c, messages: c * 7 }));
  },
  topUsers() {
    if (state.phase !== "week") return [];
    return [
      { end_user_identifier: "visitor-4c21", message_count: 46, conversation_count: 6, last_active: now() },
      { end_user_identifier: "visitor-9a07", message_count: 31, conversation_count: 4, last_active: now() },
      { end_user_identifier: "visitor-e5b3", message_count: 27, conversation_count: 5, last_active: now() },
      { end_user_identifier: "visitor-12fd", message_count: 19, conversation_count: 3, last_active: now() },
      { end_user_identifier: "visitor-7b8e", message_count: 14, conversation_count: 2, last_active: now() },
    ];
  },
  engagement() {
    if (state.phase !== "week")
      return { avg_messages_per_conversation: 0, avg_session_duration_minutes: 0, returning_user_rate: 0 };
    return { avg_messages_per_conversation: 7.0, avg_session_duration_minutes: 6.4, returning_user_rate: 0.42 };
  },
};

// ───────────────────────────── canned answers ─────────────────────────────
const ANSWERS = [
  {
    match: /tell me about yourself|introduce|about yourself/i,
    text:
      "Great question! Use the Present → Past → Future framework from your Interview Playbook. " +
      "Start with your current role and one measurable win, connect 1–2 past experiences that led you here, " +
      "then close with why this PM role is the logical next step. Keep it under 90 seconds. " +
      "Want me to help you draft yours?",
  },
  {
    match: /salary|negotiat|offer|compensation/i,
    text:
      "Start with enthusiasm, not a number: \"I'm really excited about this role and want to make it work.\" " +
      "Then anchor with market data — \"Based on my research, roles like this are in the $X–$Y range.\" " +
      "Pause and let them respond first. Never accept on the call; ask for the offer in writing. " +
      "What's the range you've been offered so far?",
  },
  {
    match: /.*/,
    text:
      "Happy to help! Based on what I've learned from your playbook, the key is to be specific, " +
      "lead with impact, and practice out loud. What's the role you're preparing for?",
  },
];

// Split into word-ish tokens like an LLM tokenizer would (keeps trailing spaces).
function tokenize(text) {
  return text.match(/\S+\s*/g) || [];
}

// ───────────────────────────── helpers ─────────────────────────────
function cors(req, res) {
  const origin = req.headers.origin || "*";
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", req.headers["access-control-request-headers"] || "*");
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function parseJson(buf) {
  try {
    return JSON.parse(buf.toString("utf8") || "{}");
  } catch {
    return {};
  }
}

async function streamAnswer(req, res, message) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
  const started = Date.now();
  const answer = ANSWERS.find((a) => a.match.test(message)).text;

  await sleep(jitter(TTFT_MS, TTFT_MS * 0.14)); // retrieval + time-to-first-token
  for (const token of tokenize(answer)) {
    if (res.destroyed) return;
    const evt = `data: ${JSON.stringify({ token })}\n\n`;
    if (SPLIT_CHUNKS) {
      // deliberately split events (and multi-byte chars) across TCP chunks, like real proxies do
      const buf = Buffer.from(evt), cut = Math.max(1, Math.floor(buf.length / 2) - 1);
      res.write(buf.subarray(0, cut));
      await sleep(8);
      res.write(buf.subarray(cut));
    } else res.write(evt);
    await sleep(jitter(TOKEN_MS, TOKEN_MS * 0.4));
  }
  res.write(
    `data: ${JSON.stringify({ done: true, conversation_uuid: uuid(), response_time_ms: Date.now() - started })}\n\n`
  );
  res.end();
}

// ───────────────────────────── router ─────────────────────────────
const routes = [];
const on = (method, pattern, handler) => routes.push({ method, pattern, handler });

// control
on("POST", /^\/__reset$/, (req, res) => (reset(), json(res, 200, { ok: true })));
on("POST", /^\/__phase\/(\w+)$/, (req, res, m) => ((state.phase = m[1]), json(res, 200, { phase: state.phase })));

// auth
on("POST", /^\/api\/auth\/login$/, async (req, res) => {
  await sleep(650);
  json(res, 200, { access_token: "demo." + crypto.randomBytes(16).toString("hex"), token_type: "bearer" });
});
on("POST", /^\/api\/auth\/register$/, async (req, res) => {
  await sleep(650);
  json(res, 200, { access_token: "demo." + crypto.randomBytes(16).toString("hex"), token_type: "bearer" });
});
on("GET", /^\/api\/auth\/me$/, (req, res) => json(res, 200, USER));
on("POST", /^\/api\/auth\/logout$/, (req, res) => json(res, 200, { ok: true }));

// chatbot
on("GET", /^\/api\/chatbots\/my-chatbot$/, (req, res) =>
  state.chatbot ? json(res, 200, state.chatbot) : json(res, 404, { detail: "Chatbot not found" })
);
on("POST", /^\/api\/chatbots$/, async (req, res, m, body) => {
  await sleep(900);
  state.chatbot = {
    id: 1,
    user_id: USER.id,
    is_active: true,
    share_token: SHARE_TOKEN,
    share_enabled: false,
    created_at: now(),
    ...parseJson(body),
  };
  json(res, 201, state.chatbot);
});
on("PUT", /^\/api\/chatbots\/my-chatbot$/, async (req, res, m, body) => {
  await sleep(500);
  Object.assign(state.chatbot, parseJson(body));
  json(res, 200, state.chatbot);
});
on("PUT", /^\/api\/chatbots\/my-chatbot\/share$/, async (req, res, m, body) => {
  await sleep(450);
  state.chatbot.share_enabled = !!parseJson(body).share_enabled;
  json(res, 200, state.chatbot);
});

// knowledge
on("GET", /^\/api\/documents$/, (req, res) => json(res, 200, state.documents));
on("POST", /^\/api\/documents\/upload$/, async (req, res, m, body) => {
  const filename = (body.toString("latin1").match(/filename="([^"]+)"/) || [])[1] || "document.pdf";
  await sleep(1400);
  const doc = {
    id: state.documents.length + 1,
    document_uuid: uuid(),
    filename,
    file_type: filename.split(".").pop().toUpperCase(),
    file_size: 2_516_582,
    token_count: 48_210,
    status: "completed",
    created_at: now(),
  };
  state.documents.push(doc);
  json(res, 201, doc);
});
on("GET", /^\/api\/training-notes$/, (req, res) => json(res, 200, state.notes));
on("GET", /^\/api\/transcripts$/, (req, res) => json(res, 200, state.transcripts));
on("GET", /^\/api\/website-sources$/, (req, res) => json(res, 200, state.websites));
on("GET", /^\/api\/(audio|sitemap)-sources$/, (req, res) => json(res, 200, []));

// chat (streaming)
on("POST", /^\/api\/chat\/message\/stream$/, async (req, res, m, body) =>
  streamAnswer(req, res, parseJson(body).message || "")
);
on("POST", /^\/api\/chat\/shared\/([\w-]+)\/message\/stream$/, async (req, res, m, body) =>
  streamAnswer(req, res, parseJson(body).message || "")
);
on("GET", /^\/api\/chat\/shared\/([\w-]+)$/, (req, res, m) =>
  state.chatbot && state.chatbot.share_enabled && m[1] === state.chatbot.share_token
    ? json(res, 200, { name: state.chatbot.name, is_active: true })
    : json(res, 404, { detail: "Not found" })
);
on("GET", /^\/api\/chat\/shared\/([\w-]+)\/lead-config$/, (req, res) =>
  json(res, 200, { enabled: false, ask_after_messages: 3, collect_name: true, collect_email: true, collect_phone: false })
);
on("GET", /^\/api\/chat\/conversations$/, (req, res) => json(res, 200, []));

// analytics
on("GET", /^\/api\/analytics\/creator\/overview$/, (req, res) =>
  state.chatbot ? json(res, 200, analytics.overview()) : json(res, 404, { detail: "No chatbot" })
);
on("GET", /^\/api\/analytics\/creator\/usage-over-time$/, (req, res) => json(res, 200, analytics.usage()));
on("GET", /^\/api\/analytics\/creator\/top-users$/, (req, res) => json(res, 200, analytics.topUsers()));
on("GET", /^\/api\/analytics\/creator\/engagement-metrics$/, (req, res) => json(res, 200, analytics.engagement()));
on("GET", /^\/api\/analytics\/creator\/conversations-detail$/, (req, res) => json(res, 200, []));
on("GET", /^\/api\/analytics\/feedback-summary$/, (req, res) =>
  json(res, 200, state.phase === "week"
    ? { thumbs_up: 212, thumbs_down: 14, total: 226, positive_rate: 0.94 }
    : { thumbs_up: 0, thumbs_down: 0, total: 0, positive_rate: null })
);
on("GET", /^\/api\/analytics\/missed-questions$/, (req, res) => json(res, 200, []));
on("GET", /^\/api\/analytics\/quality$/, (req, res) =>
  json(res, 200, { avg_response_time_ms: state.phase === "week" ? 1300 : null, missed_questions_count: 0 })
);

// training
on("GET", /^\/api\/training\/suggestions$/, (req, res) => json(res, 200, []));
on("GET", /^\/api\/training\/history$/, (req, res) => json(res, 200, []));

// ───────────────────────────── server ─────────────────────────────
const server = http.createServer(async (req, res) => {
  cors(req, res);
  if (req.method === "OPTIONS") return res.writeHead(204).end();

  const { pathname } = new URL(req.url, `http://${req.headers.host}`);
  const body = await readBody(req);

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = pathname.match(r.pattern);
    if (m) {
      try {
        return await r.handler(req, res, m, body);
      } catch (err) {
        console.error(err);
        return json(res, 500, { detail: "Mock error" });
      }
    }
  }
  if (process.env.MOCK_VERBOSE) console.warn(`[mock] 404 ${req.method} ${pathname}`);
  json(res, 404, { detail: "Not found" });
});

server.listen(PORT, () => console.log(`[mock-api] listening on http://localhost:${PORT}`));
