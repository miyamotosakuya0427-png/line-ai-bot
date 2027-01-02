"use strict";

const http = require("node:http");
const crypto = require("node:crypto");
const { errorName, openAIErrorCode } = require("./safe-log");
const { wakeJarvis, wakeIfIdle, isConfigured } = require("./jarvis-client");
const access = require("./line-access");
const chatForms = [
  access,
  require("./line-check"), require("./line-guide"), require("./line-summary"), require("./line-attendance"),
  require("./line-site-profit"), require("./line-receivables"), require("./line-budget"), require("./line-tax"),
  require("./line-finance-list"),
  require("./line-daily-report"), require("./line-finance")
];

const PORT = Number(process.env.PORT || 3000);
const MAX_BODY_BYTES = 1024 * 1024;
// LINE reply tokens last about one minute, so leave room for the reply itself.
const OPENAI_TIMEOUT_MS = 45_000;
const LINE_TIMEOUT_MS = 10_000;
// Who may use the bot is not changed by a message that took longer than this to arrive.
const ACCESS_MAX_AGE_MS = 60_000;
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DEDUPE_ENTRIES = 10_000;
const DEFAULT_USER_DAILY_LIMIT = 50;
const DEFAULT_TOTAL_DAILY_LIMIT = 500;
const recentEvents = new Map();
const latestEventTimes = new Map();
// The latest preview for each sender and button such as 日報を登録: { shownAt }. Every
// preview has its own object, so a late answer for an old one cannot change a newer one.
const previews = new Map();
// Results of a save that could not be sent, shown when the same button is pressed again.
const lostAnswers = new Map();
const CONFIRM = /(?:を登録|を確定)$/;
const pendingWork = new Set();
const usage = { day: "", total: 0, bySender: new Map() };

function verifySignature(body, signature, secret = process.env.LINE_CHANNEL_SECRET) {
  if (!secret || typeof signature !== "string" || !signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(body).digest();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(signature)) return false;
  const supplied = Buffer.from(signature, "base64");
  if (supplied.toString("base64") !== signature) return false;
  return supplied.length === expected.length &&
    crypto.timingSafeEqual(supplied, expected);
}

async function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  // Keep the socket open when the limit is hit so the 413 response can be sent.
  const source = typeof req.iterator === "function"
    ? req.iterator({ destroyOnReturn: false })
    : req;
  for await (const chunk of source) {
    size += chunk.length;
    if (size > maxBytes) {
      const error = new Error("Request body too large");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function extractOutputText(data) {
  if (typeof data?.output_text === "string" && data.output_text.trim()) {
    return data.output_text.trim();
  }
  for (const item of data?.output || []) {
    for (const content of item?.content || []) {
      if (content?.type === "output_text" && typeof content.text === "string" && content.text.trim()) {
        return content.text.trim();
      }
    }
  }
  return "";
}

async function requestOpenAI(body) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OpenAI is not configured");

  const response = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + apiKey
    },
    body: JSON.stringify({ model: process.env.OPENAI_MODEL || "gpt-5.6-luna", ...body }),
    signal: AbortSignal.timeout(OPENAI_TIMEOUT_MS)
  });

  if (!response.ok) {
    console.error("OpenAI API request failed", {
      status: response.status,
      code: await openAIErrorCode(response)
    });
    throw new Error("OpenAI API request failed");
  }

  const data = await response.json();
  const answer = extractOutputText(data);
  if (!answer) throw new Error("OpenAI returned no text");
  return answer;
}

// Without this, the chat AI may answer "saved" to a report that reached it as a question.
function chatInstructions() {
  const limits = "このトークで質問に答えるAIです。あなた自身は、日報や経費などの登録・保存・訂正・取消はできません。" +
    "「登録しました」「記録しました」のように、行っていないことを行ったと答えないでください。";
  return isConfigured()
    ? limits + "登録を頼まれたら、まだ登録されていないことを伝え、Botとの1対1のトークで、最初の文字を「日報」「経費」「売上」のどれかにして送り直すよう案内してください。" +
      "ほかにできることは「使い方」と送ると表示されます。"
    : limits;
}

function getAIReply(message) {
  return requestOpenAI({
    instructions: chatInstructions(),
    input: [{ role: "user", content: [{ type: "input_text", text: message }] }]
  });
}

async function replyToLINE(replyToken, text, choices = []) {
  const accessToken = process.env.LINE_CHANNEL_ACCESS_TOKEN;
  if (!accessToken) throw new Error("LINE is not configured");

  const replyText = String(text || "").trim().slice(0, 5000) ||
    "申し訳ありません。回答を取得できませんでした。";

  const response = await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + accessToken
    },
    body: JSON.stringify({
      replyToken,
      messages: [{
        type: "text",
        text: replyText,
        // A choice is a label, or a label with different text to send.
        ...(choices.length && {
          quickReply: {
            items: choices.map((choice) => ({
              type: "action",
              action: { type: "message", label: choice.label || choice, text: choice.text || choice }
            }))
          }
        })
      }]
    }),
    signal: AbortSignal.timeout(LINE_TIMEOUT_MS)
  });

  if (!response.ok) {
    console.error("LINE reply failed", { status: response.status });
    throw new Error("LINE reply failed");
  }
}

function claimEvent(eventId, now = Date.now()) {
  if (!eventId) return true;
  for (const [key, expiresAt] of recentEvents) {
    if (expiresAt <= now) recentEvents.delete(key);
  }
  if (recentEvents.has(eventId)) return false;
  if (recentEvents.size >= MAX_DEDUPE_ENTRIES) {
    const oldest = recentEvents.keys().next().value;
    if (oldest) recentEvents.delete(oldest);
  }
  recentEvents.set(eventId, now + DEDUPE_TTL_MS);
  return true;
}

function setLimited(map, key, value) {
  map.delete(key);
  if (map.size >= MAX_DEDUPE_ENTRIES) map.delete(map.keys().next().value);
  map.set(key, value);
}

const confirmKey = (userId, text) => userId + " " + text.normalize("NFKC");

// Sends a form's answer. New contents can be saved only once they have been shown:
// until the reply succeeds, a button from an earlier preview is refused.
async function replyFromForm(event, message, result, pressed) {
  const { text, choices = [] } = result;
  const userId = event.source.userId;
  if (CONFIRM.test(message)) {
    try {
      await replyToLINE(event.replyToken, text, choices);
    } catch (error) {
      // Finished, but the sender does not know. Offering the same button means it is not finished.
      if (!choices.includes(message) && previews.get(confirmKey(userId, message)) === pressed) setLimited(lostAnswers, confirmKey(userId, message), result);
      throw error;
    }
    return;
  }
  const keys = choices.map((choice) => choice.text || choice)
    .filter((choice) => CONFIRM.test(choice)).map((choice) => confirmKey(userId, choice));
  const preview = { shownAt: Infinity };
  for (const key of keys) {
    lostAnswers.delete(key);
    setLimited(previews, key, preview);
  }
  await replyToLINE(event.replyToken, text, choices);
  preview.shownAt = Date.now();
}

// LINE may deliver a message late and out of order. An old "save" must not
// confirm a draft made after it, and an old entry must not replace a newer one.
function isOutdated(event) {
  const userId = event.source?.userId;
  const sentAt = event.timestamp;
  if (!userId || !Number.isFinite(sentAt)) return false;
  const latest = latestEventTimes.get(userId);
  if (latest !== undefined && sentAt < latest) return true;
  setLimited(latestEventTimes, userId, sentAt);
  return false;
}

function allowedUserIds() {
  return new Set((process.env.LINE_ALLOWED_USER_IDS || "")
    .split(",").map((id) => id.trim()).filter(Boolean));
}

// With an owner set, only the owner and people registered with the owner's code may use the
// bot, and the allowlist is not used. Otherwise, with no allowlist, every sender may.
async function checkSender(source) {
  if (access.isOwnerMode()) return access.checkSender(source);
  const allowed = allowedUserIds();
  return allowed.size === 0 || allowed.has(source?.userId) ? "allowed" : "denied";
}

function dailyLimit(name, fallback) {
  const raw = (process.env[name] || "").trim();
  return /^\d+$/.test(raw) ? Number(raw) : fallback;
}

// Counts are per process and reset at midnight in Japan or on restart.
function consumeDailyQuota(source, now = Date.now()) {
  const day = new Date(now + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  if (usage.day !== day) {
    usage.day = day;
    usage.total = 0;
    usage.bySender.clear();
  }
  const sender = source?.userId || source?.groupId || source?.roomId || "unknown";
  const count = usage.bySender.get(sender) || 0;
  if (count >= dailyLimit("LINE_DAILY_LIMIT", DEFAULT_USER_DAILY_LIMIT) ||
      usage.total >= dailyLimit("LINE_DAILY_TOTAL_LIMIT", DEFAULT_TOTAL_DAILY_LIMIT)) {
    return false;
  }
  usage.bySender.set(sender, count + 1);
  usage.total += 1;
  return true;
}

function unregisteredMessage(source) {
  const text = "このアカウントは未登録のため利用できません。";
  // Do not post a member's ID into a group or room.
  return source?.type === "user" && source.userId
    ? text + (access.isOwnerMode() ? "\n代表者から受け取ったコードを「利用登録 コード」の形で送ってください。" : "") + "\n管理者に次のIDを伝えてください。\nユーザーID: " + source.userId
    : text;
}

async function processEvent(event) {
  if (event?.type !== "message" || event?.message?.type !== "text" || !event.replyToken) {
    return;
  }

  const eventId = event.webhookEventId;
  if (!claimEvent(eventId)) {
    console.info("Duplicate LINE event ignored");
    return;
  }

  try {
    const message = String(event.message.text || "").trim();
    if (!message) return;
    // Compared on arrival, before the sender is checked, so that the order is kept.
    const outdated = isOutdated(event);
    const reserved = await access.answerReserved(message, event.source);
    if (reserved) {
      await replyToLINE(event.replyToken, reserved.text);
      return;
    }
    const sender = await checkSender(event.source);
    if (sender === "unknown") {
      await replyToLINE(event.replyToken, "利用者の確認ができませんでした。1分ほど待ってから、もう一度送ってください。");
      return;
    }
    if (sender !== "allowed") {
      console.info("Unregistered LINE sender rejected");
      await replyToLINE(event.replyToken, unregisteredMessage(event.source));
      return;
    }
    wakeIfIdle();
    // "Today" is the day the message was sent, even if it arrives after midnight.
    const sentAt = Number.isFinite(event.timestamp) ? event.timestamp : Date.now();
    // Steps that need no AI (help, confirm, cancel) do not use the daily quota.
    const form = chatForms.find((item) => item.handles(message, event.source));
    if (form && outdated) {
      console.info("Outdated LINE message ignored");
      await replyToLINE(event.replyToken, "前に送られたメッセージが遅れて届いたため、処理しませんでした。必要な場合は、もう一度送ってください。");
      return;
    }
    if (form === access && (event.deliveryContext?.isRedelivery === true || Date.now() - sentAt > ACCESS_MAX_AGE_MS)) {
      // After a restart nothing here shows what was carried out since, and an old "stop"
      // could stop someone who registered again.
      console.info("Late access command ignored");
      await replyToLINE(event.replyToken, "利用者の管理のメッセージが遅れて届いたため、処理しませんでした。「利用者一覧」で今の状態を確認し、必要ならもう一度送ってください。");
      return;
    }
    const pressed = form && previews.get(confirmKey(event.source.userId, message));
    if (pressed && sentAt < pressed.shownAt) {
      await replyToLINE(event.replyToken, "確認の内容を表示する前に送られたため、まだ登録していません。\n最後に表示された内容を確かめて、もう一度送ってください。進まない場合は、内容から送り直してください。", [message]);
      return;
    }
    if (form) {
      const key = confirmKey(event.source.userId, message);
      const lost = lostAnswers.get(key);
      lostAnswers.delete(key);
      const result = lost || await form.handleCommand(message, event.source.userId, sentAt);
      if (result) {
        await replyFromForm(event, message, result, pressed);
        console.info("LINE event processed", { type: event.type, handled: "form" });
        return;
      }
    }
    if (!consumeDailyQuota(event.source)) {
      console.warn("Daily LINE AI limit reached");
      await replyToLINE(event.replyToken, "本日の利用上限に達しました。明日またお試しください。");
      return;
    }
    if (form) {
      const result = await form.createDraft(message, event.source.userId, requestOpenAI, sentAt);
      await replyFromForm(event, message, result);
      console.info("LINE event processed", { type: event.type, handled: "draft" });
      return;
    }
    const answer = await getAIReply(message);
    // A report written without 日報 in front ends up here, so offer the way to the forms.
    const offers = isConfigured() && event.source?.type === "user" ? ["日報", "経費", "使い方"] : [];
    await replyToLINE(event.replyToken, answer, offers);
    console.info("LINE event processed", { type: event.type, handled: "chat" });
  } catch (error) {
    console.error("LINE event processing failed", {
      name: errorName(error)
    });
    try {
      await replyToLINE(
        event.replyToken,
        "申し訳ありません。AIの回答処理中にエラーが発生しました。時間をおいて再度お試しください。"
      );
    } catch (replyError) {
      console.error("LINE fallback reply failed", {
        name: errorName(replyError)
      });
    }
  }
}

// Reply tokens expire quickly, so one slow answer must not hold up other senders.
async function processEvents(events) {
  await Promise.all(events.map(processEvent));
}

function createServer() {
  return http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    if (req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("株式会社One LINE AI Bot is running");
      return;
    }

    if (req.method !== "POST" || req.url !== "/webhook") {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    try {
      const body = await readRequestBody(req);
      const signature = req.headers["x-line-signature"];
      if (!verifySignature(body, signature)) {
        res.writeHead(401);
        res.end("Unauthorized");
        return;
      }

      let payload;
      try {
        payload = JSON.parse(body.toString("utf8"));
      } catch {
        res.writeHead(400);
        res.end("Invalid JSON");
        return;
      }

      if (!payload || !Array.isArray(payload.events)) {
        res.writeHead(400);
        res.end("Invalid webhook payload");
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("OK");

      console.info("LINE webhook accepted", {
        eventCount: payload.events.length
      });

      const work = processEvents(payload.events).catch((error) => {
        console.error("Webhook background processing failed", {
          name: errorName(error)
        });
      }).finally(() => pendingWork.delete(work));
      pendingWork.add(work);
    } catch (error) {
      if (res.headersSent) return;
      const status = Number.isInteger(error.statusCode) ? error.statusCode : 500;
      res.writeHead(status, {
        "Content-Type": "text/plain; charset=utf-8",
        "Connection": "close"
      });
      res.end(status === 413 ? "Payload Too Large" : "Request Failed");
      console.error("Webhook request rejected", { status });
    }
  });
}

if (require.main === module) {
  for (const name of ["OPENAI_API_KEY", "LINE_CHANNEL_SECRET", "LINE_CHANNEL_ACCESS_TOKEN"]) {
    if (!process.env[name]) console.error(name + " is not set");
  }
  if (!access.isOwnerMode() && allowedUserIds().size === 0) {
    console.warn("Neither LINE_OWNER_USER_ID nor LINE_ALLOWED_USER_IDS is set: anyone who can message this account can use the AI");
  }
  const server = createServer();
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;
  server.listen(PORT, "0.0.0.0", () => {
    console.info("LINE AI Bot running on port " + PORT);
    void wakeJarvis();
  });
  // Finish replies already in progress before a deploy or restart stops the process.
  const shutdown = () => server.close(async () => {
    await Promise.allSettled([...pendingWork]);
    process.exit(0);
  });
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = {
  createServer,
  verifySignature,
  readRequestBody,
  extractOutputText,
  claimEvent,
  consumeDailyQuota
};
