// cf-inbox 本地测试：不连 Cloudflare、不发真实邮件。
// 用模拟 KV + 模拟 ForwardableEmailMessage 跑 worker.js 的 email() 与 fetch()，
// 验证：GV 语音留言存入、GV 短信存入、非 GV 丢弃、Gmail 转发验证邮件例外存入、
// API 列表/全文/标已读/鉴权 401。
// 运行：node --test test/test-worker.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { parseEmail, isGoogleVoiceEmail } from "../src/worker.js";

// ---- 模拟 KV（实现 Worker 用到的 get/put/delete/list 子集）----
class MockKV {
  constructor() { this.map = new Map(); }
  async get(key, type) {
    const v = this.map.get(key);
    if (v === undefined) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key, value) { this.map.set(key, typeof value === "string" ? value : JSON.stringify(value)); }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "", limit = 1000 } = {}) {
    const keys = [...this.map.keys()].filter((k) => k.startsWith(prefix)).sort()
      .slice(0, limit).map((name) => ({ name }));
    return { keys, list_complete: true, cursor: undefined };
  }
}

function makeEnv(kv, overrides = {}) {
  return {
    INBOX_KV: kv,
    INBOX_TOKEN: "test-token-123",
    INBOX_ADDRESS: "inbox@example.com",
    ALLOWED_ORIGIN: "https://mail.example.com",
    GV_ONLY: "true",
    GV_MATCH_MODE: "standard",
    FORWARD_TO: "test-forward@example.com",
    ...overrides,
  };
}

// 模拟 ForwardableEmailMessage：envelope to 固定是 inbox@example.com，
// 头里的 To 是原始收件账号（7 个源 Gmail 之一），用于区分来源。
function mockMessage({ from, headerTo, subject, date, rawText }) {
  const forwardCalls = [];
  const msg = {
    from: from.includes("<") ? from.match(/[\w.+-]+@[\w.-]+/)[0] : from,
    to: "inbox@example.com",
    // 注意：Node 的 Headers 只接受 Latin-1 字符，中文主题放不进去；
    // 真实 Worker 里 headers 由平台提供。Worker 本身只解析 message.raw，
    // 不读 message.headers，所以这里只放 ASCII 头即可。
    headers: new Headers({ From: from, To: headerTo, Date: date }),
    raw: new Response(rawText).body,
    rawSize: new TextEncoder().encode(rawText).length,
    canBeForwarded: true,
    rejected: null,
    forwardCalls,
    setReject(reason) { this.rejected = reason; },
    async forward(dest) { forwardCalls.push(dest); },
    async reply() { throw new Error("reply 不在测试范围"); },
  };
  return msg;
}

const GV_VOICEMAIL_RAW = [
  "From: Google Voice <voice-noreply@google.com>",
  "To: user1@example.com",
  "Subject: New voicemail from (520) 848-9662",
  "Date: Mon, 07 Dec 2026 10:00:00 +0000",
  "Message-ID: <gv-voicemail-001@google.com>",
  "Content-Type: multipart/alternative; boundary=\"BOUNDARY123\"",
  "",
  "--BOUNDARY123",
  "Content-Type: text/plain; charset=UTF-8",
  "",
  "Hi, this is a test voicemail transcript. Please call me back.",
  "Play message: https://voice.google.com/voicemail/abc123",
  "",
  "--BOUNDARY123",
  "Content-Type: text/html; charset=UTF-8",
  "",
  "<p>Hi, this is a test voicemail transcript.</p><p><a href=\"https://voice.google.com/voicemail/abc123\">Play message</a></p>",
  "",
  "--BOUNDARY123--",
  "",
].join("\r\n");

const GV_SMS_RAW = [
  "From: 15551234567@txt.voice.google.com",
  "To: user2@example.com",
  "Subject: New text message from (555) 123-4567",
  "Date: Mon, 07 Dec 2026 10:05:00 +0000",
  "Message-ID: <gv-sms-001@google.com>",
  "Content-Type: text/plain; charset=UTF-8",
  "Content-Transfer-Encoding: 7bit",
  "",
  "Hello, this is a test SMS forwarded from Google Voice.",
  "",
].join("\r\n");

const NON_GV_RAW = [
  "From: Weekly Deals <newsletter@example.com>",
  "To: user1@example.com",
  "Subject: 本周优惠：全场 8 折",
  "Date: Mon, 07 Dec 2026 10:10:00 +0000",
  "Message-ID: <newsletter-001@example.com>",
  "Content-Type: text/plain; charset=UTF-8",
  "",
  "本周全场 8 折，点击查看。",
  "",
].join("\r\n");

const VERIFY_RAW = [
  "From: Gmail Team <forwarding-noreply@google.com>",
  "To: user1@example.com",
  "Subject: Gmail Forwarding Confirmation",
  "Date: Mon, 07 Dec 2026 09:00:00 +0000",
  "Message-ID: <gmail-verify-001@google.com>",
  "Content-Type: text/plain; charset=UTF-8",
  "",
  "Please confirm your forwarding address by clicking the link or entering the code 123456.",
  "",
].join("\r\n");

async function seedInbox() {
  const kv = new MockKV();
  const env = makeEnv(kv);
  const m1 = mockMessage({ from: "Google Voice <voice-noreply@google.com>", headerTo: "user1@example.com", subject: "New voicemail from (520) 848-9662", date: "Mon, 07 Dec 2026 10:00:00 +0000", rawText: GV_VOICEMAIL_RAW });
  const m2 = mockMessage({ from: "15551234567@txt.voice.google.com", headerTo: "user2@example.com", subject: "New text message from (555) 123-4567", date: "Mon, 07 Dec 2026 10:05:00 +0000", rawText: GV_SMS_RAW });
  const m3 = mockMessage({ from: "Weekly Deals <newsletter@example.com>", headerTo: "user1@example.com", subject: "本周优惠：全场 8 折", date: "Mon, 07 Dec 2026 10:10:00 +0000", rawText: NON_GV_RAW });
  const m4 = mockMessage({ from: "Gmail Team <forwarding-noreply@google.com>", headerTo: "user1@example.com", subject: "Gmail Forwarding Confirmation", date: "Mon, 07 Dec 2026 09:00:00 +0000", rawText: VERIFY_RAW });
  await worker.email(m1, env, {});
  await worker.email(m2, env, {});
  await worker.email(m3, env, {});
  await worker.email(m4, env, {});
  return { kv, env, messages: [m1, m2, m3, m4] };
}

test("parseEmail：解析 multipart 语音留言（文本+HTML+链接）", () => {
  const p = parseEmail(GV_VOICEMAIL_RAW);
  assert.equal(p.subject, "New voicemail from (520) 848-9662");
  assert.match(p.from, /voice-noreply@google\.com/);
  assert.match(p.text, /test voicemail transcript/);
  assert.match(p.html, /voice\.google\.com\/voicemail/);
  assert.match(p.snippet, /test voicemail transcript/);
  assert.equal(p.attachments.length, 0);
});

test("isGoogleVoiceEmail：语音留言与短信命中，非 GV 不命中", () => {
  const env = makeEnv(new MockKV());
  assert.equal(isGoogleVoiceEmail(parseEmail(GV_VOICEMAIL_RAW), env).isGV, true);
  assert.equal(isGoogleVoiceEmail(parseEmail(GV_SMS_RAW), env).isGV, true);
  assert.equal(isGoogleVoiceEmail(parseEmail(NON_GV_RAW), env).isGV, false);
  // strict 模式：只看发件人/域名，主题关键词不再算数
  const strict = makeEnv(new MockKV(), { GV_MATCH_MODE: "strict" });
  assert.equal(isGoogleVoiceEmail(parseEmail(GV_VOICEMAIL_RAW), strict).isGV, true);
  assert.equal(isGoogleVoiceEmail(parseEmail(GV_SMS_RAW), strict).isGV, true);
});

test("email()：只存 GV 邮件，非 GV 丢弃只计数，验证邮件例外存入", async () => {
  const { kv, messages } = await seedInbox();
  const index = await kv.get("inbox:index", "json");
  assert.equal(index.length, 3, "应只存 3 封：语音留言、短信、验证邮件");
  assert.equal(index[0].subject, "Gmail Forwarding Confirmation", "最新在前");
  assert.equal(index.filter((m) => m.unread).length, 3);
  // 来源账号区分：语音留言来自 user1，短信来自 user2
  const bySubject = Object.fromEntries(index.map((m) => [m.subject, m]));
  assert.equal(bySubject["New voicemail from (520) 848-9662"].sourceAccount, "user1@example.com");
  assert.equal(bySubject["New text message from (555) 123-4567"].sourceAccount, "user2@example.com");
  // 非 GV 被丢弃且只记数
  const dropped = await kv.get("meta:dropped", "json");
  assert.equal(dropped.droppedNonGv, 1);
  assert.equal(messages[2].rejected, null, "非 GV 是静默丢弃，不拒收退信");
  // 分发（FORWARD_TO）只对存入的 3 封各转发一次
  const forwards = messages.flatMap((m) => m.forwardCalls);
  assert.equal(forwards.length, 3);
  assert.ok(forwards.every((d) => d === "test-forward@example.com"));
});

test("fetch()：health / inbox / 全文 / 标已读 / 未授权 401", async () => {
  const { kv, env } = await seedInbox();
  const auth = { Authorization: "Bearer test-token-123" };

  const health = await worker.fetch(new Request("http://localhost/api/health"), env, {});
  const healthData = await health.json();
  assert.equal(healthData.ok, true);
  assert.equal(healthData.gvOnly, true);
  assert.equal(healthData.droppedNonGv, 1);

  const noAuth = await worker.fetch(new Request("http://localhost/api/inbox"), env, {});
  assert.equal(noAuth.status, 401);

  const inboxRes = await worker.fetch(
    new Request("http://localhost/api/inbox?limit=50", { headers: auth }), env, {});
  const inbox = await inboxRes.json();
  assert.equal(inbox.ok, true);
  assert.equal(inbox.total, 3);
  assert.equal(inbox.unread, 3);
  assert.equal(inbox.gvOnly, true);

  const firstId = inbox.messages[1].id; // 短信那封
  const msgRes = await worker.fetch(
    new Request(`http://localhost/api/message?id=${firstId}`, { headers: auth }), env, {});
  const msgData = await msgRes.json();
  assert.equal(msgData.ok, true);
  assert.match(msgData.message.text, /test SMS forwarded from Google Voice/);
  assert.equal(msgData.message.sourceAccount, "user2@example.com");

  const readRes = await worker.fetch(
    new Request(`http://localhost/api/read?id=${firstId}`, { method: "POST", headers: auth }), env, {});
  assert.equal((await readRes.json()).ok, true);
  const inbox2 = await (await worker.fetch(
    new Request("http://localhost/api/inbox?limit=50", { headers: auth }), env, {})).json();
  assert.equal(inbox2.unread, 2);
  assert.equal(inbox2.messages.find((m) => m.id === firstId).unread, false);

  const missing = await worker.fetch(
    new Request("http://localhost/api/message?id=does-not-exist", { headers: auth }), env, {});
  assert.equal(missing.status, 404);
});
