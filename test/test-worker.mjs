// cf-inbox 本地测试：不连 Cloudflare、不发真实邮件。
// 用模拟 KV + 模拟 ForwardableEmailMessage 跑 worker.js 的 email() 与 fetch()，
// 验证：GV 语音留言存入、GV 短信存入、非 GV 丢弃、Gmail 转发验证邮件例外存入、
// API 列表/全文/标已读/鉴权 401。
// 运行：node --test test/test-worker.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { parseEmail, isGoogleVoiceEmail, cleanupExpired, storedAtOf, getRetentionDays } from "../src/worker.js";

// ---- 模拟 KV（实现 Worker 用到的 get/put/delete/list 子集）----
class MockKV {
  constructor() { this.map = new Map(); this.putOptions = new Map(); }
  async get(key, type) {
    const v = this.map.get(key);
    if (v === undefined) return null;
    return type === "json" ? JSON.parse(v) : v;
  }
  async put(key, value, options) {
    this.map.set(key, typeof value === "string" ? value : JSON.stringify(value));
    this.putOptions.set(key, options || null);
  }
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
  "Subject: New voicemail from (555) 010-0001",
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
  "From: 15550100002@txt.voice.google.com",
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
  const m1 = mockMessage({ from: "Google Voice <voice-noreply@google.com>", headerTo: "user1@example.com", subject: "New voicemail from (555) 010-0001", date: "Mon, 07 Dec 2026 10:00:00 +0000", rawText: GV_VOICEMAIL_RAW });
  const m2 = mockMessage({ from: "15550100002@txt.voice.google.com", headerTo: "user2@example.com", subject: "New text message from (555) 123-4567", date: "Mon, 07 Dec 2026 10:05:00 +0000", rawText: GV_SMS_RAW });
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
  assert.equal(p.subject, "New voicemail from (555) 010-0001");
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
  assert.equal(bySubject["New voicemail from (555) 010-0001"].sourceAccount, "user1@example.com");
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

// ---- 自动清理（2026-12-24 新增 7 天、2026-12-27 改 3 天、同日改页面自选 1/3/7/30）----
const DAY = 24 * 60 * 60 * 1000;
function seedEntry(kv, { id, ageDays, now, withReceivedAt = true }) {
  const stored = now - ageDays * DAY;
  const entry = { id, subject: "s-" + id, timestamp: stored, unread: true };
  if (withReceivedAt) entry.receivedAt = new Date(stored).toISOString();
  kv.map.set("msg:" + id, JSON.stringify({ ...entry, text: "body" }));
  return entry;
}

test("cleanupExpired：删满 3 天的，留未满的与无日期的，索引全文一起删", async () => {
  const kv = new MockKV();
  const env = makeEnv(kv);
  const now = Date.now();
  const oldId = (now - 8 * DAY).toString(36) + "-oldtest1";
  const freshId = (now - 1 * DAY).toString(36) + "-freshtst";
  const edgeId = (now - 3 * DAY + 60000).toString(36) + "-edgetest"; // 差 1 分钟满 3 天
  const index = [
    seedEntry(kv, { id: freshId, ageDays: 1, now }),
    seedEntry(kv, { id: edgeId, ageDays: 3, now: now + 60000 }),
    // 旧摘要无 receivedAt：靠 id 内嵌存入时间判定
    seedEntry(kv, { id: oldId, ageDays: 8, now, withReceivedAt: false }),
    { id: "undated-entry", subject: "无日期", unread: false },
  ];
  kv.map.set("msg:undated-entry", JSON.stringify({ id: "undated-entry" }));
  kv.map.set("inbox:index", JSON.stringify(index));
  const r = await cleanupExpired(env, { now });
  assert.equal(r.deleted, 1);
  assert.equal(r.remaining, 3);
  assert.equal(await kv.get("msg:" + oldId), null, "满 3 天全文应删除");
  assert.ok(await kv.get("msg:" + freshId), "未满 3 天应保留");
  assert.ok(await kv.get("msg:" + edgeId), "差 1 分钟满 3 天应保留");
  assert.ok(await kv.get("msg:undated-entry"), "无日期不盲删");
  const after = await kv.get("inbox:index", "json");
  assert.equal(after.length, 3);
  assert.ok(!after.some((m) => m.id === oldId));
  const stats = await kv.get("meta:stats", "json");
  assert.equal(stats.total, 3);
  // 再跑一次无过期项：不重复删、不报错
  const r2 = await cleanupExpired(env, { now });
  assert.equal(r2.deleted, 0);
});

test("cleanupExpired scanOrphans：删不在索引且满 3 天的孤儿全文", async () => {
  const kv = new MockKV();
  const env = makeEnv(kv);
  const now = Date.now();
  const orphanOld = (now - 10 * DAY).toString(36) + "-orphanold";
  const orphanFresh = (now - 2 * DAY).toString(36) + "-orphanfr";
  kv.map.set("msg:" + orphanOld, "{}");
  kv.map.set("msg:" + orphanFresh, "{}");
  kv.map.set("inbox:index", "[]");
  const r = await cleanupExpired(env, { now, scanOrphans: true });
  assert.equal(r.orphansDeleted, 1);
  assert.equal(await kv.get("msg:" + orphanOld), null);
  assert.ok(await kv.get("msg:" + orphanFresh));
});

test("storedAtOf：receivedAt 优先，id 内嵌次之，timestamp 兜底，无效返回 null", () => {
  const now = Date.now();
  assert.equal(storedAtOf({ receivedAt: new Date(now).toISOString(), id: "x" }), now);
  assert.equal(storedAtOf({ id: now.toString(36) + "-abc" }), now);
  assert.equal(storedAtOf({ id: "undated", timestamp: 1234567890000 }), 1234567890000);
  assert.equal(storedAtOf({ id: "undated" }), null);
  assert.equal(storedAtOf(null), null);
});

test("email() 新邮件带 30 天 TTL 兜底；标已读重写不重置保留期", async () => {
  const { kv, env } = await seedInbox();
  const index = await kv.get("inbox:index", "json");
  assert.equal(index.length, 3);
  for (const m of index) {
    // TTL 用最大值 30 天：调大保留期时旧邮件不会被 KV 提前删
    assert.equal(kv.putOptions.get("msg:" + m.id)?.expirationTtl, 2592000, "新邮件 TTL 应为 30 天");
    assert.ok(m.receivedAt, "摘要应带 receivedAt");
  }
  // 把一封改成 2 天前存入，再标已读：TTL 应只剩约 28 天（30 天上限起算，不重置）
  const target = index[0];
  const rec = await kv.get("msg:" + target.id, "json");
  rec.receivedAt = new Date(Date.now() - 2 * DAY).toISOString();
  kv.map.set("msg:" + target.id, JSON.stringify(rec));
  const auth = { Authorization: "Bearer test-token-123" };
  const res = await worker.fetch(
    new Request(`http://localhost/api/read?id=${target.id}`, { method: "POST", headers: auth }), env, {});
  assert.equal((await res.json()).ok, true);
  const ttl = kv.putOptions.get("msg:" + target.id)?.expirationTtl;
  assert.ok(ttl > 27.9 * 86400 && ttl <= 28 * 86400, `剩余 TTL 应约 28 天，实际 ${ttl}`);
});

test("settings：默认 3 天，四档可改，无 token 401，非法值 400，health/inbox 回读", async () => {
  const kv = new MockKV();
  const env = makeEnv(kv);
  const auth = { Authorization: "Bearer test-token-123", "Content-Type": "application/json" };
  assert.equal(await getRetentionDays(env), 3, "无设置时默认 3 天");

  const noAuthGet = await worker.fetch(new Request("http://localhost/api/settings"), env, {});
  assert.equal(noAuthGet.status, 401);
  const noAuthPost = await worker.fetch(new Request("http://localhost/api/settings", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ retentionDays: 7 }),
  }), env, {});
  assert.equal(noAuthPost.status, 401);
  assert.equal(await getRetentionDays(env), 3, "无 token 不能改设置");

  for (const days of [1, 3, 7, 30]) {
    const res = await worker.fetch(new Request("http://localhost/api/settings", {
      method: "POST", headers: auth, body: JSON.stringify({ retentionDays: days }),
    }), env, {});
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.retentionDays, days);
    assert.equal(await getRetentionDays(env), days);
    const got = await (await worker.fetch(
      new Request("http://localhost/api/settings", { headers: auth }), env, {})).json();
    assert.equal(got.retentionDays, days);
    assert.deepEqual(got.retentionOptions, [1, 3, 7, 30]);
  }

  const bad = await worker.fetch(new Request("http://localhost/api/settings", {
    method: "POST", headers: auth, body: JSON.stringify({ retentionDays: 5 }),
  }), env, {});
  assert.equal(bad.status, 400);
  assert.equal(await getRetentionDays(env), 30, "非法值不改变设置");

  const health = await (await worker.fetch(new Request("http://localhost/api/health"), env, {})).json();
  assert.equal(health.retentionDays, undefined, "公开 health 不暴露清理天数");
  assert.equal(health.theme, "auto", "公开 health 只给主题");
  const healthAuth = await (await worker.fetch(
    new Request("http://localhost/api/health", { headers: auth }), env, {})).json();
  assert.equal(healthAuth.retentionDays, 30, "带 token 的 health 回读清理天数");
  const inbox = await (await worker.fetch(
    new Request("http://localhost/api/inbox", { headers: auth }), env, {})).json();
  assert.equal(inbox.retentionDays, 30);
});

test("cleanupExpired 按所选天数：四档边界各删对", async () => {
  for (const days of [1, 3, 7, 30]) {
    const kv = new MockKV();
    const env = makeEnv(kv);
    const now = Date.now();
    kv.map.set("meta:settings", JSON.stringify({ retentionDays: days }));
    const oldId = (now - (days + 1) * DAY).toString(36) + "-old" + days;
    const edgeId = (now - days * DAY + 60000).toString(36) + "-edge" + days;
    kv.map.set("inbox:index", JSON.stringify([
      seedEntry(kv, { id: edgeId, ageDays: days, now: now + 60000 }),
      seedEntry(kv, { id: oldId, ageDays: days + 1, now }),
    ]));
    const r = await cleanupExpired(env, { now });
    assert.equal(r.retentionDays, days);
    assert.equal(r.deleted, 1, `${days} 天档应删 1 封`);
    assert.equal(await kv.get("msg:" + oldId), null);
    assert.ok(await kv.get("msg:" + edgeId), `${days} 天档差 1 分钟应保留`);
  }
});

test("改小保留期立即清理；改大不误删", async () => {
  const kv = new MockKV();
  const env = makeEnv(kv);
  const now = Date.now();
  const auth = { Authorization: "Bearer test-token-123", "Content-Type": "application/json" };
  const midId = (now - 5 * DAY).toString(36) + "-midtest1"; // 5 天前
  kv.map.set("inbox:index", JSON.stringify([seedEntry(kv, { id: midId, ageDays: 5, now })]));
  // 默认 3 天时这封本该被清；先改大到 30 天：不删
  let res = await (await worker.fetch(new Request("http://localhost/api/settings", {
    method: "POST", headers: auth, body: JSON.stringify({ retentionDays: 30 }),
  }), env, {})).json();
  assert.equal(res.deleted, 0);
  assert.ok(await kv.get("msg:" + midId));
  // 再改小到 3 天：立即按新值删
  res = await (await worker.fetch(new Request("http://localhost/api/settings", {
    method: "POST", headers: auth, body: JSON.stringify({ retentionDays: 3 }),
  }), env, {})).json();
  assert.equal(res.deleted, 1);
  assert.equal(await kv.get("msg:" + midId), null);
});

test("fetch /api/inbox 顺带清理满 3 天存量；scheduled 入口可跑", async () => {
  const kv = new MockKV();
  const env = makeEnv(kv);
  const now = Date.now();
  const oldId = (now - 9 * DAY).toString(36) + "-inboxold";
  const freshId = (now - 3600000).toString(36) + "-inboxfrs";
  kv.map.set("inbox:index", JSON.stringify([
    seedEntry(kv, { id: freshId, ageDays: 0, now: now - 3600000 }),
    seedEntry(kv, { id: oldId, ageDays: 9, now }),
  ]));
  const auth = { Authorization: "Bearer test-token-123" };
  const inbox = await (await worker.fetch(
    new Request("http://localhost/api/inbox", { headers: auth }), env, {})).json();
  assert.equal(inbox.total, 1);
  assert.equal(inbox.messages[0].id, freshId);
  assert.equal(await kv.get("msg:" + oldId), null);
  await worker.scheduled({}, env, {}); // cron 入口不报错
  assert.ok(await kv.get("msg:" + freshId));
});

test("theme：公开读只给主题，改主题必须 token，与清理天数互不覆盖", async () => {
  const kv = new MockKV();
  const env = makeEnv(kv);
  const auth = { Authorization: "Bearer test-token-123", "Content-Type": "application/json" };

  const pub = await (await worker.fetch(new Request("http://localhost/api/theme"), env, {})).json();
  assert.equal(pub.ok, true);
  assert.equal(pub.theme, "auto", "无设置时默认跟随系统");
  assert.equal(pub.themeSet, false);
  assert.equal(pub.retentionDays, undefined, "公开读主题不暴露清理天数");

  const noAuth = await worker.fetch(new Request("http://localhost/api/settings", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ theme: "gradient" }),
  }), env, {});
  assert.equal(noAuth.status, 401, "无 token 改主题被拒");
  assert.equal((await (await worker.fetch(new Request("http://localhost/api/theme"), env, {})).json()).theme,
    "auto", "被拒后主题不变");

  for (const theme of ["gradient", "light", "dark", "auto"]) {
    const res = await worker.fetch(new Request("http://localhost/api/settings", {
      method: "POST", headers: auth, body: JSON.stringify({ theme }),
    }), env, {});
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.theme, theme);
    assert.equal(data.retentionDays, 3, "只改主题不覆盖清理天数");
    const pub2 = await (await worker.fetch(new Request("http://localhost/api/theme"), env, {})).json();
    assert.equal(pub2.theme, theme, "访客公开读到主人设置的颜色");
    assert.equal(pub2.themeSet, true);
  }

  const bad = await worker.fetch(new Request("http://localhost/api/settings", {
    method: "POST", headers: auth, body: JSON.stringify({ theme: "rainbow" }),
  }), env, {});
  assert.equal(bad.status, 400, "非法主题 400");

  const days = await worker.fetch(new Request("http://localhost/api/settings", {
    method: "POST", headers: auth, body: JSON.stringify({ retentionDays: 7 }),
  }), env, {});
  assert.equal((await days.json()).theme, "auto", "只改清理天数不覆盖主题");
});
