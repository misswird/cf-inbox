// cf-inbox Worker
// 功能：接收发到 inbox@example.com 的邮件（Cloudflare Email Workers），
// 解析后存入 KV，并向 Pages 前端提供 JSON API。
//
// 依据的官方接口（developers.cloudflare.com，2026-12-08 核对）：
//   export default { async email(message, env, ctx) { ... } }
//   message: ForwardableEmailMessage
//     - message.from: 发件人（信封 MAIL FROM）
//     - message.to: 收件人（信封 RCPT TO）
//     - message.headers: Headers（Subject / Message-ID / Date 等）
//     - message.raw: ReadableStream，原始 MIME 内容，只能读一次
//     - message.rawSize: 原始邮件字节数
//     - message.canBeForwarded: 是否可转发
//     - message.setReject(reason)、message.forward(rcptTo)、message.reply(...)
//   解析 MIME 官方推荐用 postal-mime：PostalMime.parse(message.raw)。
//   本文件为零依赖实现：内置了一个小而够用的 MIME 解析器（见 parseEmail），
//   覆盖纯文本、multipart、base64 / quoted-printable、RFC 2047 编码主题。
//   如需更强的解析能力，可把 parseEmail 换成 postal-mime（npm i postal-mime）。
//
// 环境变量 / 绑定（见 wrangler.toml）：
//   INBOX_KV      KV 命名空间绑定（必需）
//   INBOX_TOKEN   密钥（Secret，用 wrangler secret put 设置，禁止写进代码或配置文件）
//   INBOX_ADDRESS 收件地址变量，默认 inbox@example.com
//   ALLOWED_ORIGIN 允许跨域的前端域名，多个用逗号分隔，默认 https://mail.example.com
//
// KV 键设计：
//   msg:<id>      单封邮件完整 JSON（元数据 + 纯文本 + HTML 正文 + 附件元数据）
//   inbox:index   邮件摘要数组（最新在前，最多保留 500 封）
//   meta:stats    统计 { total, unread, updatedAt }
// 保留期（Ella 2026-12-24 要求 7 天、2026-12-27 改为 3 天，同日改为页面自选）：
//   页面可选 1 / 3 / 7 / 30 天，设置存 KV 的 meta:settings，默认 3 天，
//   换设备也一致；读写设置接口都要 token 鉴权。
//   ① 新邮件写入时带 KV expirationTtl=2592000（最大值 30 天）：TTL 只是
//      兜底上限，避免用户把保留期调大后旧邮件被 KV 提前过期删掉；
//      实际删不删由 cleanupExpired 按当前所选天数判定；
//   ② cleanupExpired 按存入时间删除满所选天数的：每天 cron 一次，
//      收新邮件、打开收件箱、改小保留期时也顺带清理，索引与全文一起删；
//   ③ 存入时间取 receivedAt，旧摘要无此字段时用 id 前缀内嵌的存入毫秒
//      （makeId 生成，实测与 receivedAt 完全一致），再不行用 timestamp；
//      三者都无法判定的不删（不盲删无日期数据）。
// 注意：附件只存元数据（文件名、类型、大小），不存内容。KV 单个值上限 25 MB，
// 正文过长会被截断并标记 truncated。需要下载附件请后续接 R2。

// ---------------------------------------------------------------------------
// Google Voice（GV）过滤 —— 待 Ella 用一封真实 GV 邮件确认后锁定
// 背景（Ella 2026-12-08 澄清）：GV 收到短信/语音留言时，Google 会给 Gmail
// 发一封通知邮件。要求就是：转发所有这样的 GV 通知邮件，其他 Gmail 邮件
// 不转发。不是只转某一条，也不是转全部 Gmail。
// 双重过滤：
//   ① Gmail 筛选器（见 README）：只把符合 GV 特征的邮件转发到本 Worker；
//   ② Worker 侧（本文件）：收到后再次判定，非 GV 直接丢弃、不存、不显示。
// 判定规则已用真实样本锁定（2026-12-08 Ella 转发的样本）：
//   样本：From Google Voice <voice-noreply@google.com>，
//   Subject “收到来自 83356 的新短信”，To user1@example.com，
//   Date 2026-11-02，正文含 voice.google.com 链接与短信通知说明，
//   In-Reply-To / References 含 txt.voice.google.com。
//   语音留言通知：From 含 voice-noreply@google.com，
//     主题如 "New voicemail from (555) 010-0001" / "New voicemail"，
//     正文含转录文本 + 链接 https://voice.google.com/voicemail...
//   短信通知：发件人形如 <号码>@txt.voice.google.com，
//     主题如 "New text message from ..." / “收到来自 … 的新短信”。
// 以下常量均可通过 wrangler.toml 的 [vars] 覆盖。
// GV_MATCH_MODE：standard（默认，发件人/主题/正文任一命中即为 GV）
//   或 strict（仅发件人或发件域名命中才算 GV，误判最少）。
// ---------------------------------------------------------------------------
// 已用真实样本锁定 —— 见上。
const GV_DEFAULT_SENDERS = ["voice-noreply@google.com"];
const GV_DEFAULT_SENDER_CONTAINS = ["googlevoice", "voice-noreply"];
const GV_DEFAULT_SENDER_DOMAINS = ["txt.voice.google.com"];
const GV_DEFAULT_SUBJECT_KEYWORDS = ["Google Voice", "New voicemail", "New text message", "Missed call", "收到来自", "新短信", "新语音留言", "未接来电"];
const GV_DEFAULT_BODY_MARKERS = ["voice.google.com/voicemail", "voice.google.com", "有关短信的电子邮件通知", "voice.google.com/settings#messaging"];

const INDEX_KEY = "inbox:index";
const STATS_KEY = "meta:stats";
const MSG_PREFIX = "msg:";
const MAX_INDEX = 500;
const MAX_BODY_CHARS = 200000; // 正文单字段截断上限（字符数）
const SETTINGS_KEY = "meta:settings";
const RETENTION_OPTIONS = [1, 3, 7, 30]; // 页面可选的自动清理天数（30 = 一个月）
const DEFAULT_RETENTION_DAYS = 3;
const THEME_OPTIONS = ["auto", "light", "dark", "gradient"]; // 页面主题四档，存 meta:settings
const DEFAULT_THEME = "auto"; // 跟随系统
const DAY_MS = 24 * 60 * 60 * 1000;
// KV TTL 用最大值 30 天兜底：调大保留期时旧邮件不会被 KV 提前删，
// 实际清理以所选天数为准（cleanupExpired）。
const MAX_RETENTION_TTL_SEC = 30 * 24 * 60 * 60; // 2592000

// 当前设置：保留天数 + 主题，同存 KV meta:settings，缺失/非法时用默认值。
// themeSet 表示主题是否已被主人显式保存过（前端迁移旧 localStorage 主题用）。
export async function getSettings(env) {
  let retentionDays = DEFAULT_RETENTION_DAYS;
  let theme = DEFAULT_THEME;
  let themeSet = false;
  try {
    const settings = await env.INBOX_KV.get(SETTINGS_KEY, "json");
    const days = settings && Number(settings.retentionDays);
    if (RETENTION_OPTIONS.includes(days)) retentionDays = days;
    if (settings && THEME_OPTIONS.includes(settings.theme)) {
      theme = settings.theme;
      themeSet = true;
    }
  } catch { /* 读不到设置就用默认值，不阻塞收信/清理 */ }
  return { retentionDays, theme, themeSet };
}

export async function getRetentionDays(env) {
  return (await getSettings(env)).retentionDays;
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

function makeId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function jsonResponse(data, status = 200, request = null, env = null) {
  const headers = { "Content-Type": "application/json; charset=utf-8" };
  return new Response(JSON.stringify(data), { status, headers: corsHeaders(request, env, headers) });
}

function corsHeaders(request, env, extra = {}) {
  const headers = { ...extra };
  const origin = request ? request.headers.get("Origin") || "" : "";
  const allowed = (env && env.ALLOWED_ORIGIN ? env.ALLOWED_ORIGIN : "")
    .split(",").map((s) => s.trim()).filter(Boolean);
  if (allowed.length === 0) {
    headers["Access-Control-Allow-Origin"] = "*";
  } else if (origin && allowed.includes(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Vary"] = "Origin";
  }
  headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
  headers["Access-Control-Allow-Headers"] = "Authorization, X-Inbox-Token, Content-Type";
  headers["Access-Control-Max-Age"] = "86400";
  return headers;
}

function isAuthorized(request, env) {
  const token = env && env.INBOX_TOKEN;
  if (!token) return true; // 未设置密钥时放行（仅供部署前本地测试）；正式部署必须设置
  const auth = request.headers.get("Authorization") || "";
  const xToken = request.headers.get("X-Inbox-Token") || "";
  return auth === `Bearer ${token}` || xToken === token;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ---------------------------------------------------------------------------
// MIME 解析（零依赖）
// ---------------------------------------------------------------------------

// 解码 =?UTF-8?B?...?= / =?UTF-8?Q?...?= 形式的 RFC 2047 编码词
function decodeEncodedWords(value) {
  if (!value) return "";
  return value.replace(/=\?([^?]+)\?([BQbq])\?([^?]*)\?=/g, (_, charset, enc, text) => {
    try {
      let bytes;
      if (enc.toUpperCase() === "B") {
        bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
      } else {
        const qp = text.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_, h) =>
          String.fromCharCode(parseInt(h, 16)));
        bytes = new TextEncoder().encode(qp);
      }
      return new TextDecoder(charset || "utf-8").decode(bytes);
    } catch {
      return text;
    }
  });
}

function decodeQuotedPrintable(text) {
  const withoutSoftBreaks = text.replace(/=\r?\n/g, "");
  const bytes = [];
  for (let i = 0; i < withoutSoftBreaks.length; i++) {
    const ch = withoutSoftBreaks[i];
    if (ch === "=" && /^[0-9A-Fa-f]{2}$/.test(withoutSoftBreaks.slice(i + 1, i + 3))) {
      bytes.push(parseInt(withoutSoftBreaks.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(ch.charCodeAt(0) & 0xff);
    }
  }
  return bytes;
}

function decodeBodyBytes(body, encoding, charset) {
  const enc = (encoding || "7bit").toLowerCase().trim();
  let bytes;
  if (enc === "base64") {
    const clean = body.replace(/\s/g, "");
    try {
      bytes = Uint8Array.from(atob(clean), (c) => c.charCodeAt(0));
    } catch {
      bytes = new TextEncoder().encode(body);
    }
  } else if (enc === "quoted-printable") {
    bytes = Uint8Array.from(decodeQuotedPrintable(body));
  } else {
    bytes = new TextEncoder().encode(body);
  }
  try {
    return new TextDecoder(charset || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

function parseHeaderBlock(block) {
  const headers = {};
  const lines = block.split(/\r?\n/);
  let current = "";
  for (const line of lines) {
    if (/^[ \t]/.test(line) && current) {
      headers[current] += " " + line.trim();
    } else {
      const idx = line.indexOf(":");
      if (idx > 0) {
        current = line.slice(0, idx).trim().toLowerCase();
        headers[current] = line.slice(idx + 1).trim();
      }
    }
  }
  return headers;
}

function splitHeaderBody(raw) {
  const idx = raw.search(/\r?\n\r?\n/);
  if (idx === -1) return { headerBlock: raw, body: "" };
  const sepLen = raw.slice(idx, idx + 4).startsWith("\r\n\r\n") ? 4 : 2;
  return { headerBlock: raw.slice(0, idx), body: raw.slice(idx + sepLen) };
}

function parseContentType(value) {
  const result = { type: "text/plain", params: {} };
  if (!value) return result;
  const parts = value.split(";");
  result.type = (parts[0] || "text/plain").trim().toLowerCase();
  for (const part of parts.slice(1)) {
    const m = part.match(/^\s*([^=]+)=(?:"([^"]*)"|([^;]*))\s*$/);
    if (m) result.params[m[1].trim().toLowerCase()] = (m[2] !== undefined ? m[2] : m[3] || "").trim();
  }
  return result;
}

// 递归解析一个 MIME 段，收集 text / html / attachments
function parsePart(raw, out) {
  const { headerBlock, body } = splitHeaderBody(raw);
  const headers = parseHeaderBlock(headerBlock);
  const ct = parseContentType(headers["content-type"]);
  const charset = ct.params.charset || "utf-8";
  const encoding = headers["content-transfer-encoding"] || "7bit";

  if (ct.type.startsWith("multipart/")) {
    const boundary = ct.params.boundary;
    if (!boundary) return;
    const segments = body.split("--" + boundary);
    for (const seg of segments) {
      const trimmed = seg.replace(/^\r?\n/, "").replace(/\r?\n?--\s*$/, "");
      if (!trimmed.trim() || trimmed.trim() === "--") continue;
      parsePart(trimmed, out);
    }
    return;
  }

  const decoded = decodeBodyBytes(body, encoding, charset);
  const disp = (headers["content-disposition"] || "").toLowerCase();
  let filename = "";
  const fnMatch = (headers["content-disposition"] || "").match(/filename\*?=(?:"([^"]*)"|([^;]*))/i)
    || (headers["content-type"] || "").match(/name\*?=(?:"([^"]*)"|([^;]*))/i);
  if (fnMatch) filename = decodeEncodedWords((fnMatch[1] || fnMatch[2] || "").trim());

  const isAttachment = disp.includes("attachment") || (!!filename && ct.type !== "text/plain" && ct.type !== "text/html");
  if (isAttachment || (filename && disp.includes("attachment"))) {
    out.attachments.push({
      filename: filename || "未命名附件",
      contentType: ct.type,
      size: new TextEncoder().encode(decoded).length,
    });
    return;
  }
  if (ct.type === "text/plain" && !out.text) out.text = decoded;
  else if (ct.type === "text/html" && !out.html) out.html = decoded;
  else if (ct.type === "text/plain" && out.text) out.text += "\n" + decoded;
  else if (ct.type === "text/html" && out.html) out.html += decoded;
}

function stripHtml(html) {
  return html.replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ").trim();
}

// 解析整封原始邮件，返回结构化对象
export function parseEmail(rawText) {
  const { headerBlock, body } = splitHeaderBody(rawText);
  const headers = parseHeaderBlock(headerBlock);
  const out = { text: "", html: "", attachments: [] };
  const ct = parseContentType(headers["content-type"]);
  if (ct.type.startsWith("multipart/")) {
    parsePart(rawText, out);
  } else {
    parsePart(rawText, out);
  }
  // 兜底：如果没有任何正文，把 body 当纯文本
  if (!out.text && !out.html && body.trim()) {
    out.text = decodeBodyBytes(body, headers["content-transfer-encoding"], ct.params.charset);
  }
  const text = (out.text || "").trim();
  const html = (out.html || "").trim();
  const snippetSource = text || (html ? stripHtml(html) : "");
  return {
    subject: decodeEncodedWords(headers["subject"] || "(无主题)"),
    from: decodeEncodedWords(headers["from"] || ""),
    to: decodeEncodedWords(headers["to"] || ""),
    date: headers["date"] || "",
    messageId: headers["message-id"] || "",
    text: text.slice(0, MAX_BODY_CHARS),
    html: html.slice(0, MAX_BODY_CHARS),
    snippet: snippetSource.replace(/\s+/g, " ").slice(0, 140),
    attachments: out.attachments,
    truncated: text.length > MAX_BODY_CHARS || html.length > MAX_BODY_CHARS,
  };
}

// ---------------------------------------------------------------------------
// KV 存取
// ---------------------------------------------------------------------------

async function readIndex(env) {
  const raw = await env.INBOX_KV.get(INDEX_KEY, "json");
  return Array.isArray(raw) ? raw : [];
}

async function writeIndex(env, index) {
  await env.INBOX_KV.put(INDEX_KEY, JSON.stringify(index.slice(0, MAX_INDEX)));
}

async function writeStats(env, index) {
  const unread = index.filter((m) => m.unread).length;
  await env.INBOX_KV.put(STATS_KEY, JSON.stringify({
    total: index.length, unread, updatedAt: new Date().toISOString(),
  }));
}

// 一封邮件的存入时间（毫秒）。优先 receivedAt；旧摘要没有该字段时，
// id 前缀就是 makeId() 写入时的 Date.now()（36 进制），实测与
// receivedAt 完全一致；最后才用邮件 Date 的 timestamp。都判定不了返回 null。
export function storedAtOf(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.receivedAt) {
    const t = Date.parse(entry.receivedAt);
    if (Number.isFinite(t)) return t;
  }
  if (typeof entry.id === "string") {
    const ms = parseInt(entry.id.split("-")[0], 36);
    // 合理范围（2020–2100）外不采信，避免误判任意字符串
    if (Number.isFinite(ms) && ms > 1577836800000 && ms < 4102444800000) return ms;
  }
  if (typeof entry.timestamp === "number" && Number.isFinite(entry.timestamp)) return entry.timestamp;
  return null;
}

function isExpired(entry, now, retentionDays = DEFAULT_RETENTION_DAYS) {
  const storedAt = storedAtOf(entry);
  return storedAt !== null && now - storedAt >= retentionDays * DAY_MS;
}

// 清理存满所选天数的历史消息：索引条目与 msg: 全文一起删。
// scanOrphans=true 时再扫一遍 msg: 键，删掉不在索引里且已过期的孤儿
// （索引超 500 截断等情况下全文会残留）；cron 与收新邮件时开启，
// 收件箱轮询时关闭，避免每 15 秒 list 一次。无过期项时不写 KV。
export async function cleanupExpired(env, { now = Date.now(), scanOrphans = false, retentionDays = null } = {}) {
  const days = RETENTION_OPTIONS.includes(retentionDays) ? retentionDays : await getRetentionDays(env);
  const index = await readIndex(env);
  const expired = index.filter((m) => isExpired(m, now, days));
  let kept = index;
  if (expired.length > 0) {
    kept = index.filter((m) => !isExpired(m, now, days));
    for (const m of expired) await env.INBOX_KV.delete(MSG_PREFIX + m.id);
    await writeIndex(env, kept);
    await writeStats(env, kept);
  }
  let orphansDeleted = 0;
  if (scanOrphans) {
    const inIndex = new Set(kept.map((m) => m.id));
    let cursor;
    do {
      const page = await env.INBOX_KV.list({ prefix: MSG_PREFIX, limit: 1000, cursor });
      for (const key of page.keys) {
        const id = key.name.slice(MSG_PREFIX.length);
        if (!inIndex.has(id) && isExpired({ id }, now, days)) {
          await env.INBOX_KV.delete(key.name);
          orphansDeleted++;
        }
      }
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
  }
  return { deleted: expired.length, orphansDeleted, remaining: kept.length, index: kept, retentionDays: days };
}

function gvList(envValue, defaults) {
  if (envValue === undefined || envValue === "") return defaults;
  return envValue.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
}

// 判定一封已解析的邮件是否为 Google Voice 邮件。
// 返回 { isGV, matched }，matched 列出命中的规则，便于排查和确认。
// 注意：发件人地址以 From 头为准（parsed.from），信封发件人作后备。
export function isGoogleVoiceEmail(parsed, env, envelopeFrom = "") {
  const mode = ((env && env.GV_MATCH_MODE) || "standard").toLowerCase();
  const senders = gvList(env && env.GV_SENDERS, GV_DEFAULT_SENDERS);
  const senderContains = gvList(env && env.GV_SENDER_CONTAINS, GV_DEFAULT_SENDER_CONTAINS);
  const domains = gvList(env && env.GV_SENDER_DOMAINS, GV_DEFAULT_SENDER_DOMAINS);
  const subjectKw = gvList(env && env.GV_SUBJECT_KEYWORDS, GV_DEFAULT_SUBJECT_KEYWORDS);
  const bodyMarkers = gvList(env && env.GV_BODY_MARKERS, GV_DEFAULT_BODY_MARKERS);
  const fromRaw = (parsed.from || envelopeFrom || "").toLowerCase();
  const fromAddr = (fromRaw.match(/[\w.+-]+@[\w.-]+/) || [""])[0];
  const fromDomain = fromAddr.split("@")[1] || "";
  const subject = parsed.subject || "";
  const body = ((parsed.text || "") + "\n" + (parsed.html || "")).toLowerCase();
  const matched = [];
  if (senders.includes(fromAddr)) matched.push("发件人 " + fromAddr);
  if (senderContains.some((s) => fromAddr.includes(s))) matched.push("发件人含 " + senderContains.find((s) => fromAddr.includes(s)));
  if (domains.includes(fromDomain)) matched.push("发件域名 " + fromDomain);
  if (mode !== "strict") {
    if (subjectKw.some((k) => subject.toLowerCase().includes(k))) matched.push("主题关键词");
    if (bodyMarkers.some((mk) => body.includes(mk))) matched.push("正文含 voice.google.com 链接");
  }
  return { isGV: matched.length > 0, matched };
}

// pp.ua 验证码/激活邮件（Ella 2026-12-12 要求与 GV 一起进同一收件页）：
// 发件域名为 nic.ua / drs.ua / pp.ua（含子域），或主题/正文同时含 pp.ua
// 与验证码/激活类关键词，才放行；其他邮件仍丢弃。
export function isPpUaEmail(parsed, envelopeFrom = "") {
  const fromRaw = (parsed.from || envelopeFrom || "").toLowerCase();
  const fromAddr = (fromRaw.match(/[\w.+-]+@[\w.-]+/) || [""])[0];
  const fromDomain = fromAddr.split("@")[1] || "";
  const matched = [];
  if (["nic.ua", "drs.ua", "pp.ua"].some((d) => fromDomain === d || fromDomain.endsWith("." + d))) {
    matched.push("pp.ua 发件域名 " + fromDomain);
  }
  const subject = (parsed.subject || "").toLowerCase();
  const body = ((parsed.text || "") + "\n" + (parsed.html || "")).toLowerCase();
  const kw = ["activation", "verification", "verify", "code", "验证码", "激活", "驗證碼", "啟用"];
  if ((subject.includes("pp.ua") || body.includes("pp.ua")) && kw.some((k) => subject.includes(k) || body.includes(k))) {
    matched.push("pp.ua 验证码/激活关键词");
  }
  return { isPpUa: matched.length > 0, matched };
}

// 非 GV 邮件被丢弃时只记一个数字（不存邮件内容），用于排查“为什么没收到”。
async function bumpDropped(env) {
  const raw = await env.INBOX_KV.get("meta:dropped", "json");
  const n = raw && typeof raw.droppedNonGv === "number" ? raw.droppedNonGv + 1 : 1;
  await env.INBOX_KV.put("meta:dropped", JSON.stringify({
    droppedNonGv: n, updatedAt: new Date().toISOString(),
  }));
  return n;
}

// Gmail 转发地址验证邮件例外：
// Gmail 要求先验证转发地址（inbox@example.com）才会转发。验证邮件是 Google
// 发来的确认信（不是 GV 邮件），按 GV 过滤会被丢弃，导致无法点验证链接。
// 因此这类邮件例外存入收件箱（标记为安装验证邮件），验证完成后
// Gmail 才会开始转发 GV 邮件；日常使用中这类邮件几乎不会再出现。
function isSetupVerificationEmail(parsed) {
  const from = (parsed.from || "").toLowerCase();
  const subject = parsed.subject || "";
  return from.includes("forwarding-noreply")
    || subject.includes("Forwarding Confirmation")
    || subject.includes("转发确认")
    || subject.includes("确认您的转发地址");
}

function summaryOf(record) {
  return {
    id: record.id, from: record.from, to: record.to, subject: record.subject,
    date: record.date, timestamp: record.timestamp, snippet: record.snippet,
    hasAttachments: record.attachments.length > 0,
    attachmentCount: record.attachments.length, unread: record.unread,
    gvMatched: record.gvMatched || [],
    sourceAccount: record.sourceAccount || record.to || "",
    receivedAt: record.receivedAt || "",
  };
}

// ---------------------------------------------------------------------------
// 邮件接收：Email Workers 入口
// ---------------------------------------------------------------------------

async function handleEmail(message, env, ctx) {
  const inboxAddress = (env.INBOX_ADDRESS || "inbox@example.com").toLowerCase();
  const to = (message.to || "").toLowerCase();
  const localPart = inboxAddress.split("@")[0];
  if (!to.includes(localPart)) {
    message.setReject(`仅接收发往 ${inboxAddress} 的邮件`);
    return;
  }
  // KV 单个值上限 25 MB；超过直接拒收，避免写入失败
  if (message.rawSize && message.rawSize > 25 * 1024 * 1024) {
    message.setReject("邮件过大（超过 25 MB），已拒收");
    return;
  }
  // message.raw 是只能读一次的 ReadableStream，读一次后复用解析结果
  const rawText = await new Response(message.raw).text();
  const parsed = parseEmail(rawText);

  // —— 第二重过滤（Worker 侧）：只收 GV 邮件，非 GV 直接丢弃 ——
  // Gmail 筛选器是第一重过滤；即使有非 GV 邮件误发到这里，也不会存入 KV、
  // 不会出现在收件箱里，只把丢弃数量记在 meta:dropped 供排查。
  const gvOnly = (env.GV_ONLY || "true").toLowerCase() !== "false";
  let gvCheck = { isGV: true, matched: [] };
  if (gvOnly) {
    gvCheck = isGoogleVoiceEmail(parsed, env, message.from);
    if (!gvCheck.isGV) {
      const ppCheck = isPpUaEmail(parsed, message.from);
      if (ppCheck.isPpUa) gvCheck = { isGV: true, matched: ppCheck.matched };
    }
    if (!gvCheck.isGV) {
      // 例外：Gmail 转发地址验证邮件照常存入（见 isSetupVerificationEmail），
      // 否则验证链接永远点不到；其他非 GV 邮件直接丢弃。
      if (isSetupVerificationEmail(parsed)) {
        gvCheck = { isGV: true, matched: ["Gmail 转发验证邮件（安装验证）"] };
      } else {
        await bumpDropped(env);
        return;
      }
    }
  }

  const timestamp = parsed.date ? Date.parse(parsed.date) || Date.now() : Date.now();
  const record = {
    id: makeId(),
    messageId: parsed.messageId,
    from: parsed.from || message.from || "",
    to: parsed.to || message.to || "",
    subject: parsed.subject,
    date: parsed.date || new Date(timestamp).toISOString(),
    timestamp,
    snippet: parsed.snippet,
    text: parsed.text,
    html: parsed.html,
    attachments: parsed.attachments,
    rawSize: message.rawSize || rawText.length,
    truncated: parsed.truncated,
    unread: true,
    gvMatched: gvCheck.matched,
    // sourceAccount：这封信原本是发给哪个源 Gmail 账号的（Gmail 转发时会
    // 保留原始 To 头）。7 个源账号都转发到同一个收件地址时，靠它区分来源。
    sourceAccount: parsed.to || "",
    receivedAt: new Date().toISOString(),
  };
  // 带 30 天 TTL 兜底（最大值）：实际保留天数由 cleanupExpired 按设置判定，
  // 调大保留期时这封不会被 KV 提前删；索引条目由 cleanupExpired 同步移除
  await env.INBOX_KV.put(MSG_PREFIX + record.id, JSON.stringify(record), { expirationTtl: MAX_RETENTION_TTL_SEC });
  const index = await readIndex(env);
  // 同一 Message-ID 去重（Gmail 转发偶尔会重发）
  if (record.messageId && index.some((m) => m.messageId === record.messageId)) {
    await env.INBOX_KV.delete(MSG_PREFIX + record.id);
    return;
  }
  index.unshift(summaryOf(record));
  await writeIndex(env, index);
  await writeStats(env, index);
  // 顺带清理过期的存量（后台执行，不拖慢收信；失败不影响本封已存入）
  const cleanup = cleanupExpired(env, { scanOrphans: true }).catch((err) =>
    console.log(`自动清理失败：${err && err.message ? err.message : err}`));
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(cleanup); else await cleanup;

  // —— 可选分发（方案 B，默认关闭）——
  // 若设置了 FORWARD_TO（多个地址用逗号分隔），把这封 GV 邮件再转发给其余
  // 目标邮箱。目标地址必须先在 Cloudflare Email Routing 的“目标地址”里验
  // 证通过，否则 message.forward() 会失败。转发失败不影响本封邮件已存入 KV。
  // 若走方案 A（Gmail 筛选器直接转发到 6 个地址），请保持 FORWARD_TO 为空。
  const forwardTo = (env.FORWARD_TO || "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const dest of forwardTo) {
    try {
      await message.forward(dest);
    } catch (err) {
      console.log(`转发到 ${dest} 失败：${err && err.message ? err.message : err}`);
    }
  }
}

// ---------------------------------------------------------------------------
// HTTP API：给 Pages 前端用
// ---------------------------------------------------------------------------

async function handleFetch(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request, env) });
  }

  // 公开读主题：访客打开页面就要看到主人设置的颜色，只暴露 theme，不暴露其他设置/邮件
  if (path === "/api/theme" && request.method === "GET") {
    const { theme, themeSet } = await getSettings(env);
    return jsonResponse({ ok: true, theme, themeSet, themeOptions: THEME_OPTIONS }, 200, request, env);
  }

  if (path === "/api/health") {
    const dropped = await env.INBOX_KV.get("meta:dropped", "json");
    const settings = await getSettings(env);
    const authorized = isAuthorized(request, env);
    return jsonResponse({
      ok: true, service: "cf-inbox", time: new Date().toISOString(),
      inbox: env.INBOX_ADDRESS || "inbox@example.com",
      auth: env.INBOX_TOKEN ? "on" : "off（未设置 INBOX_TOKEN，正式部署前请设置）",
      gvOnly: (env.GV_ONLY || "true").toLowerCase() !== "false",
      gvMatchMode: (env.GV_MATCH_MODE || "standard").toLowerCase(),
      droppedNonGv: dropped && typeof dropped.droppedNonGv === "number" ? dropped.droppedNonGv : 0,
      theme: settings.theme,
      // 清理天数等设置只给带 token 的请求，公开 health 不暴露
      ...(authorized ? {
        retentionDays: settings.retentionDays,
        retentionOptions: RETENTION_OPTIONS,
      } : {}),
      forwardToCount: (env.FORWARD_TO || "").split(",").map((s) => s.trim()).filter(Boolean).length,
    }, 200, request, env);
  }

  // 除健康检查外，其余接口都需要密钥（已设置时）
  if (!isAuthorized(request, env)) {
    return jsonResponse({ ok: false, error: "未授权：请提供正确的 INBOX_TOKEN" }, 401, request, env);
  }

  if (path === "/api/settings" && request.method === "GET") {
    const settings = await getSettings(env);
    return jsonResponse({
      ok: true, retentionDays: settings.retentionDays, retentionOptions: RETENTION_OPTIONS,
      theme: settings.theme, themeOptions: THEME_OPTIONS,
    }, 200, request, env);
  }

  // 写设置（清理天数/主题）都必须带 token（上方已鉴权）；可只改一项，另一项保留
  if (path === "/api/settings" && request.method === "POST") {
    let body = null;
    try { body = await request.json(); } catch { /* 非 JSON 下面统一报错 */ }
    const hasDays = body && body.retentionDays !== undefined;
    const hasTheme = body && body.theme !== undefined;
    const days = hasDays ? Number(body.retentionDays) : null;
    const theme = hasTheme ? String(body.theme) : null;
    if (!hasDays && !hasTheme) {
      return jsonResponse({ ok: false, error: "请提供 retentionDays 或 theme" }, 400, request, env);
    }
    if (hasDays && !RETENTION_OPTIONS.includes(days)) {
      return jsonResponse({
        ok: false, error: `retentionDays 只能是 ${RETENTION_OPTIONS.join(" / ")}`,
      }, 400, request, env);
    }
    if (hasTheme && !THEME_OPTIONS.includes(theme)) {
      return jsonResponse({
        ok: false, error: `theme 只能是 ${THEME_OPTIONS.join(" / ")}`,
      }, 400, request, env);
    }
    const current = await getSettings(env);
    const next = {
      retentionDays: hasDays ? days : current.retentionDays,
      theme: hasTheme ? theme : current.theme,
      updatedAt: new Date().toISOString(),
    };
    await env.INBOX_KV.put(SETTINGS_KEY, JSON.stringify(next));
    // 改了清理天数才立即按新天数清理一次（改小马上生效；改大不会误删）
    const result = hasDays
      ? await cleanupExpired(env, { scanOrphans: true, retentionDays: days })
      : { deleted: 0, orphansDeleted: 0, remaining: null };
    return jsonResponse({
      ok: true, retentionDays: next.retentionDays, retentionOptions: RETENTION_OPTIONS,
      theme: next.theme, themeOptions: THEME_OPTIONS,
      deleted: result.deleted, orphansDeleted: result.orphansDeleted, remaining: result.remaining,
    }, 200, request, env);
  }

  if (path === "/api/inbox" && request.method === "GET") {
    const limit = Math.min(Math.max(parseInt(url.searchParams.get("limit") || "50", 10) || 50, 1), 100);
    const cursor = Math.max(parseInt(url.searchParams.get("cursor") || "0", 10) || 0, 0);
    // 打开收件箱时顺带清掉过期的（无过期项时不写 KV，轮询无额外开销）
    const { index, retentionDays } = await cleanupExpired(env);
    const page = index.slice(cursor, cursor + limit);
    const nextCursor = cursor + page.length < index.length ? String(cursor + page.length) : null;
    const dropped = await env.INBOX_KV.get("meta:dropped", "json");
    return jsonResponse({
      ok: true, total: index.length,
      unread: index.filter((m) => m.unread).length,
      messages: page, nextCursor, retentionDays, retentionOptions: RETENTION_OPTIONS,
      gvOnly: (env.GV_ONLY || "true").toLowerCase() !== "false",
      droppedNonGv: dropped && typeof dropped.droppedNonGv === "number" ? dropped.droppedNonGv : 0,
    }, 200, request, env);
  }

  if (path === "/api/message" && request.method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!id) return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400, request, env);
    const record = await env.INBOX_KV.get(MSG_PREFIX + id, "json");
    if (!record) return jsonResponse({ ok: false, error: "找不到这封邮件" }, 404, request, env);
    const retentionDays = await getRetentionDays(env);
    if (isExpired(record, Date.now(), retentionDays)) {
      await cleanupExpired(env, { retentionDays });
      return jsonResponse({ ok: false, error: `这封邮件已满 ${retentionDays} 天，已自动清理` }, 404, request, env);
    }
    return jsonResponse({ ok: true, message: record }, 200, request, env);
  }

  if (path === "/api/read" && request.method === "POST") {
    const id = url.searchParams.get("id") || "";
    if (!id) return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400, request, env);
    const record = await env.INBOX_KV.get(MSG_PREFIX + id, "json");
    if (!record) return jsonResponse({ ok: false, error: "找不到这封邮件" }, 404, request, env);
    if (record.unread) {
      record.unread = false;
      // 重写全文时 TTL 按 30 天上限的剩余量设，不能把保留期重新起算；
      // 实际删不删仍由 cleanupExpired 按所选天数判定
      const storedAt = storedAtOf(record);
      const remainingSec = storedAt === null ? MAX_RETENTION_TTL_SEC
        : Math.floor((storedAt + MAX_RETENTION_TTL_SEC * 1000 - Date.now()) / 1000);
      if (remainingSec < 60) {
        // 已满 30 天上限（或 KV TTL 最小值 60 秒内）：直接清理这封
        await env.INBOX_KV.delete(MSG_PREFIX + id);
        const index = (await readIndex(env)).filter((m) => m.id !== id);
        await writeIndex(env, index);
        await writeStats(env, index);
        return jsonResponse({ ok: true, expired: true }, 200, request, env);
      }
      await env.INBOX_KV.put(MSG_PREFIX + id, JSON.stringify(record), { expirationTtl: remainingSec });
      const index = await readIndex(env);
      const item = index.find((m) => m.id === id);
      if (item) item.unread = false;
      await writeIndex(env, index);
      await writeStats(env, index);
    }
    return jsonResponse({ ok: true }, 200, request, env);
  }

  if (path === "/api/delete" && request.method === "POST") {
    const id = url.searchParams.get("id") || "";
    if (!id) return jsonResponse({ ok: false, error: "缺少 id 参数" }, 400, request, env);
    await env.INBOX_KV.delete(MSG_PREFIX + id);
    const index = (await readIndex(env)).filter((m) => m.id !== id);
    await writeIndex(env, index);
    await writeStats(env, index);
    return jsonResponse({ ok: true }, 200, request, env);
  }

  if (path === "/" && request.method === "GET") {
    return jsonResponse({
      ok: true, service: "cf-inbox",
      inbox: env.INBOX_ADDRESS || "inbox@example.com",
      endpoints: ["/api/health", "/api/theme", "/api/inbox", "/api/message?id=...", "/api/read", "/api/delete", "/api/settings"],
    }, 200, request, env);
  }

  return jsonResponse({ ok: false, error: "未知接口" }, 404, request, env);
}

export default {
  async fetch(request, env, ctx) {
    try {
      return await handleFetch(request, env);
    } catch (err) {
      return jsonResponse({ ok: false, error: String(err && err.message ? err.message : err) }, 500, request, env);
    }
  },
  async email(message, env, ctx) {
    await handleEmail(message, env, ctx);
  },
  // 每日 cron（UTC 03:17）：按所选天数清理历史消息，含孤儿全文
  async scheduled(event, env, ctx) {
    const result = await cleanupExpired(env, { scanOrphans: true });
    console.log(`自动清理（保留 ${result.retentionDays} 天）：删除 ${result.deleted} 封，孤儿 ${result.orphansDeleted}，剩余 ${result.remaining}`);
  },
};

// 供本地测试复用（不影响 Worker 部署）
export { escapeHtml };
