const http = require("http");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { version: APP_VERSION } = require("./package.json");

const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 60;

function parseBoolean(value, name) {
  if (value === undefined || value === null || value === "") return false;
  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`${name} must be an explicit true/false value`);
}

function readTokenFile(filePath) {
  const fileStat = fs.lstatSync(filePath);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw new Error("BRIDGE_TOKEN_FILE must be a regular file, not a symbolic link");
  }
  if (typeof process.getuid === "function" && fileStat.uid !== process.getuid()) {
    throw new Error("BRIDGE_TOKEN_FILE must be owned by the current user");
  }
  if ((fileStat.mode & 0o777) !== 0o600) {
    throw new Error("BRIDGE_TOKEN_FILE must have mode 600");
  }
  return fs.readFileSync(filePath, "utf8").trim();
}

function loadConfig(env = process.env) {
  const hosts = [...new Set((env.HOSTS || env.HOST || "127.0.0.1")
    .split(",")
    .map((host) => host.trim())
    .filter(Boolean))];
  const tokenFile = typeof env.BRIDGE_TOKEN_FILE === "string" ? env.BRIDGE_TOKEN_FILE.trim() : "";
  const inlineToken = typeof env.BRIDGE_TOKEN === "string" ? env.BRIDGE_TOKEN.trim() : "";
  const allowedHosts = [...new Set((env.ALLOWED_HOSTS || "")
    .split(",")
    .map((host) => normalizeHostname(host))
    .filter(Boolean))];

  return {
    hosts,
    allowedHosts,
    port: Number(env.PORT || 8765),
    token: inlineToken || (tokenFile ? readTokenFile(tokenFile) : ""),
    tokenFile,
    inbox: env.INBOX || path.join(os.homedir(), "Desktop", "phone-drop-inbox"),
    maxBody: Number(env.MAX_BODY || 200 * 1024 * 1024),
    trustProxy: parseBoolean(env.TRUST_PROXY, "TRUST_PROXY"),
    rateWindowMs: RATE_WINDOW_MS,
    rateMax: RATE_MAX,
  };
}

function normalizeHostname(host) {
  return String(host || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
}

function isLoopbackHost(host) {
  const normalized = String(host || "")
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  return net.isIP(normalized) === 4 && normalized.split(".")[0] === "127";
}

// What is wrong with one normalised ALLOWED_HOSTS entry, or "" when it is
// fine. The single source of the rule: validateConfig uses it at startup and
// scripts/install-launchd.sh uses it (through allowedHostsProblem) before it
// writes the LaunchAgent.
function allowedHostProblem(host) {
  // "mac.local:8765" would otherwise load fine and never match, because the
  // Host check compares host names with the port already stripped. A colon
  // followed by digits is only legal as part of a bare IPv6 address.
  if (/:\d+$/.test(host) && net.isIP(host) !== 6) {
    return `ALLOWED_HOSTS entry "${host}" has a port; list host names only (e.g. mac.local), the port is ignored when matching`;
  }
  if (!/^[a-z0-9.:-]+$/.test(host) || (host.includes(":") && net.isIP(host) !== 6)) {
    return "ALLOWED_HOSTS must be a comma-separated list of host names or IP addresses, without ports";
  }
  return "";
}

// Checks a raw comma-separated ALLOWED_HOSTS value the way the installer
// needs it: every entry must pass allowedHostProblem, and an empty entry
// ("a,,b", a trailing comma, only spaces) is reported instead of being
// dropped as loadConfig does, because in an install command it is a typo.
// Returns "" or one line naming the offending entry.
function allowedHostsProblem(raw) {
  const entries = String(raw).split(",");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index].trim();
    if (!entry) return `entry ${index + 1} of ${entries.length} is empty; remove the stray comma or space`;
    const problem = allowedHostProblem(normalizeHostname(entry));
    if (problem) return `entry ${index + 1} ("${entry}") is not accepted: ${problem}`;
  }
  return "";
}

function validateConfig(config) {
  if (!Array.isArray(config.hosts) || config.hosts.length === 0) {
    throw new Error("HOSTS must contain at least one listen address");
  }
  if (config.hosts.length > 1 && config.hosts.some((host) => host === "0.0.0.0" || host === "::")) {
    throw new Error("A wildcard listen address cannot be combined with additional HOSTS entries");
  }
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) {
    throw new Error("PORT must be an integer between 0 and 65535");
  }
  if (!Number.isFinite(config.maxBody) || config.maxBody <= 0) {
    throw new Error("MAX_BODY must be a positive number");
  }
  if (!Number.isFinite(config.rateWindowMs) || config.rateWindowMs <= 0) {
    throw new Error("rateWindowMs must be a positive number");
  }
  if (!Number.isInteger(config.rateMax) || config.rateMax <= 0) {
    throw new Error("rateMax must be a positive integer");
  }
  if (config.token.includes("\r") || config.token.includes("\n")) {
    throw new Error("BRIDGE_TOKEN must not contain line breaks");
  }
  if (config.token && !/^[A-Za-z0-9._~+\/-]+=*$/.test(config.token)) {
    throw new Error("BRIDGE_TOKEN must use Bearer-safe characters");
  }
  const allowedHosts = config.allowedHosts || [];
  if (!Array.isArray(allowedHosts)) {
    throw new Error("ALLOWED_HOSTS must be a comma-separated list of host names or IP addresses, without ports");
  }
  for (const host of allowedHosts) {
    const problem = allowedHostProblem(host);
    if (problem) throw new Error(problem);
  }
  if (config.hosts.some((host) => !isLoopbackHost(host)) && config.token.length < 32) {
    throw new Error("A BRIDGE_TOKEN of at least 32 characters is required for every non-loopback listen address");
  }
  return config;
}

function nowStamp() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function json(res, status, body, extraHeaders = {}) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": data.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(data);
}

function html(res, body) {
  const data = Buffer.from(body);
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": data.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(self)",
  });
  res.end(data);
}

function notFound(res) {
  json(res, 404, { error: "not_found" });
}

// Rejections close the connection: the client may still be sending a large
// request body (requestTimeout is 0 for slow uploads), and nothing will read
// it, so keeping the socket would only hold a file descriptor open.
function unauthorized(res) {
  json(res, 401, { error: "unauthorized" }, {
    "www-authenticate": 'Bearer realm="phone-file-drop"',
    connection: "close",
  });
}

function forbidden(res, error) {
  json(res, 403, { error }, { connection: "close" });
}

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::"]);

// Splits a Host header into its host name, or returns "" when it is not a
// plain host[:port] or [ipv6][:port] value.
function hostnameFromHeader(header) {
  if (typeof header !== "string") return "";
  const value = header.trim();
  const bracketed = value.match(/^\[([0-9a-fA-F:.]+)\](?::\d{1,5})?$/);
  if (bracketed) return normalizeHostname(bracketed[1]);
  const plain = value.match(/^([A-Za-z0-9.-]+)(?::\d{1,5})?$/);
  return plain ? normalizeHostname(plain[1]) : "";
}

function localInterfaceAddresses() {
  const out = new Set();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list || []) out.add(normalizeHostname(entry.address.split("%")[0]));
  }
  return out;
}

// DNS-rebinding guard: a browser page that rebinds its own name to this Mac
// still sends its own name in Host, so only names this service is actually
// reached by are served. Loopback spellings and the configured listen
// addresses are always allowed; a wildcard listener also accepts this
// machine's own interface addresses; ALLOWED_HOSTS adds names such as a
// MagicDNS or .local name.
function isAllowedHost(req, config) {
  const hostname = hostnameFromHeader(req.headers.host);
  if (!hostname) return false;
  if (isLoopbackHost(hostname)) return true;
  const listen = config.hosts.map(normalizeHostname);
  if (listen.includes(hostname)) return true;
  if ((config.allowedHosts || []).includes(hostname)) return true;
  if (listen.some((host) => WILDCARD_HOSTS.has(host)) && net.isIP(hostname)) {
    return localInterfaceAddresses().has(hostname);
  }
  return false;
}

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

// CSRF guard: a write that carries an Origin must come from this service's
// own origin (same host and port as the Host header), or from a host name
// listed in ALLOWED_HOSTS (a reverse proxy that rewrites Host to this
// service's own address leaves the browser's Origin on the outside name).
// Requests without an Origin header (curl, scripts) are not browser
// cross-site requests.
//
// A name in ALLOWED_HOSTS covers every web server reachable under that name,
// on any port. With a token that is harmless: a page from another port has no
// token and stops at 401, and the outside port of a proxy cannot be known
// here, so it is not compared. Without a token this check is all there is,
// so the origin must then be this service itself: plain http on the port the
// request arrived on.
function isAllowedOrigin(req, config = {}) {
  if (!WRITE_METHODS.has(req.method)) return true;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== "http:" && originUrl.protocol !== "https:") return false;
    if (originUrl.origin !== origin.toLowerCase().replace(/\/$/, "")) return false;
    if ((config.allowedHosts || []).includes(normalizeHostname(originUrl.hostname))) {
      if (config.token) return true;
      const originPort = Number(originUrl.port || (originUrl.protocol === "https:" ? 443 : 80));
      if (originUrl.protocol === "http:" && originPort === req.socket.localPort) return true;
    }
    const own = new URL(`${originUrl.protocol}//${req.headers.host}`);
    return originUrl.host === own.host;
  } catch {
    return false;
  }
}

function clientKey(req, trustProxy = false) {
  const remoteAddress = req.socket.remoteAddress || "unknown";
  if (!trustProxy) return remoteAddress;

  const header = req.headers["x-forwarded-for"];
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== "string") return remoteAddress;
  // A proxy that appends instead of overwriting leaves attacker-controlled
  // values on the left. The rightmost valid address is the peer supplied by
  // the trusted proxy and cannot be displaced by a prefixed spoofed value.
  const forwarded = raw.split(",").at(-1).trim();
  return net.isIP(forwarded) ? forwarded : remoteAddress;
}

function createRateLimiter({ windowMs, max, trustProxy = false, now = () => Date.now() }) {
  const entries = new Map();
  let nextSweepAt = 0;

  function cleanup(at) {
    if (at < nextSweepAt) return;
    for (const [key, entry] of entries) {
      if (at - entry.start >= windowMs) entries.delete(key);
    }
    nextSweepAt = at + windowMs;
  }

  function check(req) {
    const at = now();
    cleanup(at);
    const key = clientKey(req, trustProxy);
    const entry = entries.get(key) || { start: at, count: 0 };
    if (at - entry.start >= windowMs) {
      entry.start = at;
      entry.count = 0;
    }
    entry.count += 1;
    entries.set(key, entry);
    return entry.count <= max;
  }

  return { check, cleanup, entries };
}

function checkToken(req, expectedToken) {
  if (!expectedToken) return true;
  const header = req.headers.authorization;
  if (typeof header !== "string") return false;
  const match = header.match(/^Bearer[ \t]+(.+)$/i);
  if (!match) return false;

  // Hash both sides to the same length first, so the comparison does the
  // same work whatever length the caller guessed and never returns early.
  const digest = (value) => crypto.createHash("sha256").update(value, "utf8").digest();
  return crypto.timingSafeEqual(digest(match[1].trim()), digest(expectedToken));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > limit) {
        // Keep the socket alive long enough for handlePost to return a real 413.
        // The data listener stays attached but stops buffering any later chunks;
        // Connection: close tells the client to stop sending after the response.
        fail(Object.assign(new Error(`body_too_large_${Math.round(limit / 1024 / 1024)}MB_limit`), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", fail);
  });
}

function safeName(name) {
  const base = path.posix.basename(String(name || "upload.bin").replace(/\\/g, "/"));
  const sanitized = base.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 100);
  return !sanitized || sanitized === "." || sanitized === ".." ? "upload.bin" : sanitized;
}

function parseMultipart(req, body) {
  const contentType = req.headers["content-type"] || "";
  const match = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!match) throw Object.assign(new Error("missing_boundary"), { statusCode: 400 });

  const boundary = "--" + (match[1] || match[2]);
  const raw = body.toString("latin1");
  const parts = raw.split(boundary).slice(1, -1);
  const fields = {};
  const files = [];

  for (let part of parts) {
    if (part.startsWith("\r\n")) part = part.slice(2);
    const splitAt = part.indexOf("\r\n\r\n");
    if (splitAt < 0) continue;

    const headerBlock = part.slice(0, splitAt);
    let data = part.slice(splitAt + 4);
    if (data.endsWith("\r\n")) data = data.slice(0, -2);

    const nameMatch = headerBlock.match(/name="([^"]+)"/i);
    const filenameMatch = headerBlock.match(/filename="([^"]*)"/i);
    const typeMatch = headerBlock.match(/content-type:\s*([^\r\n]+)/i);
    const name = nameMatch ? nameMatch[1] : "";
    const mime = typeMatch ? typeMatch[1].trim().toLowerCase() : "text/plain";

    if (filenameMatch && filenameMatch[1]) {
      const latin1Name = filenameMatch[1];
      const utf8Name = Buffer.from(latin1Name, "latin1").toString("utf8");
      const originalName = (utf8Name.includes("\uFFFD") ? latin1Name : utf8Name)
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .slice(0, 500);
      files.push({
        field: name,
        filename: safeName(originalName),
        originalName,
        mime,
        data: Buffer.from(data, "latin1"),
      });
    } else if (name) {
      fields[name] = Buffer.from(data, "latin1").toString("utf8");
    }
  }

  return { fields, files };
}

function latestItems(inbox) {
  let names;
  try {
    names = fs.readdirSync(inbox);
  } catch {
    return [];
  }
  return names
    .filter((name) => !name.startsWith("."))
    .sort()
    .reverse()
    .slice(0, 30)
    .map((name) => {
      // 单个坏条目（坏 symlink / 权限 / readdir-stat race）不应拖垮整个请求
      try {
        const stat = fs.statSync(path.join(inbox, name));
        if (!stat.isFile()) return null;
        return { name, size: stat.size, modified: stat.mtime.toISOString() };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function page(maxBody) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Phone File Drop ${APP_VERSION}</title>
  <style>
    :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; background: Canvas; color: CanvasText; }
    main { max-width: 720px; margin: 0 auto; padding: 18px; }
    h1 { font-size: 24px; margin: 12px 0 6px; }
    p { color: color-mix(in srgb, CanvasText 72%, Canvas); line-height: 1.5; }
    section { border-top: 1px solid color-mix(in srgb, CanvasText 18%, Canvas); padding: 16px 0; }
    button, input, textarea { font: inherit; }
    button, label.pick { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 0 14px; margin: 5px 5px 5px 0; border: 1px solid color-mix(in srgb, CanvasText 22%, Canvas); border-radius: 8px; background: color-mix(in srgb, CanvasText 6%, Canvas); color: CanvasText; }
    button:disabled { opacity: 0.48; }
    input[type=password] { width: min(100%, 420px); box-sizing: border-box; min-height: 44px; border-radius: 8px; padding: 0 10px; border: 1px solid color-mix(in srgb, CanvasText 22%, Canvas); background: Canvas; color: CanvasText; }
    textarea { width: 100%; box-sizing: border-box; min-height: 96px; border-radius: 8px; padding: 10px; border: 1px solid color-mix(in srgb, CanvasText 22%, Canvas); background: Canvas; color: CanvasText; }
    input[type=file] { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }
    #log { white-space: pre-wrap; overflow-wrap: anywhere; border-radius: 8px; padding: 12px; background: color-mix(in srgb, CanvasText 7%, Canvas); min-height: 100px; }
    .ok { color: #167a3c; }
    .bad { color: #b42318; }
    .muted { color: color-mix(in srgb, CanvasText 62%, Canvas); }
    .pill { display: inline-flex; align-items: center; min-height: 26px; padding: 0 8px; border-radius: 999px; background: color-mix(in srgb, CanvasText 8%, Canvas); font-size: 13px; }
  </style>
</head>
<body>
<main>
  <h1>Phone File Drop</h1>
  <p><span class="pill">${APP_VERSION}</span> 把手机里的照片、文件和文字直接送到这台 Mac 的收件箱，不经过云盘或聊天软件。</p>

  <section>
    <strong>访问凭证</strong>
    <p class="muted">Token 填一次即保存在本机浏览器；下次打开免输入，也可用带 ?token=… 的链接直接打开（会自动存好并从地址栏清掉）。换设备或想清除时点「忘记 Token」。</p>
    <input id="tokenInput" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="输入 BRIDGE_TOKEN">
    <button id="connect">连接</button>
    <button id="forgetToken">忘记 Token</button>
    <p id="authStatus" class="muted">尚未连接</p>
  </section>

  <section>
    <strong>浏览器能力</strong>
    <p id="caps" class="muted">checking...</p>
  </section>

  <section>
    <strong>上传到 Mac 收件箱</strong>
    <label class="pick">拍照上传<input id="photo" data-auth-required type="file" accept="image/*" capture="environment" disabled></label>
    <label class="pick">选图片/文件<input id="files" data-auth-required type="file" multiple disabled></label>
    <p class="muted">单次上传上限约 ${Math.round(maxBody / 1024 / 1024)} MB。上传后可以复制下面这段，粘贴给你在这台 Mac 上用的 AI 助手（比如 Claude Code），让它去处理刚收到的文件。</p>
    <textarea id="ccPrompt" readonly>先输入 Token 并连接。</textarea>
    <button id="copyPrompt" data-auth-required disabled>复制收件箱指令</button>
  </section>

  <section>
    <strong>发送一段文字</strong>
    <textarea id="textInput" placeholder="输入或粘贴一大段文字，直接发到 Mac 收件箱"></textarea>
    <button id="sendText" data-auth-required disabled>发送文字到 Mac</button>
  </section>

  <section>
    <strong>结果</strong>
    <div id="log"></div>
  </section>
</main>

<script>
const APP_VERSION = ${JSON.stringify(APP_VERSION)};
const TOKEN_KEY = "phone-file-drop-token";
{
  // 支持 ?token=… 链接直开：存好后立刻从地址栏清掉，避免 token 留在历史记录/截图里
  const urlToken = new URLSearchParams(location.search).get("token");
  if (urlToken && urlToken.trim()) {
    localStorage.setItem(TOKEN_KEY, urlToken.trim());
    const cleaned = new URL(location.href);
    cleaned.searchParams.delete("token");
    history.replaceState(null, "", cleaned.pathname + cleaned.search + cleaned.hash);
  }
}
let INBOX = "";
let CC_PROMPT = "先输入 Token 并连接。";
let connected = false;
const logEl = document.getElementById("log");
const tokenInput = document.getElementById("tokenInput");
const authStatus = document.getElementById("authStatus");

function buildPrompt(names) {
  if (!INBOX) return "先输入 Token 并连接。";
  if (!names || !names.length) return "收件箱：" + INBOX + "\\n请读取这个收件箱中最新上传的文件，帮我处理。";
  return "收件箱：" + INBOX + "\\n请读取这个收件箱里刚上传的这些文件，帮我处理：\\n  " + names.join("\\n  ");
}

function applyPrompt(names) {
  CC_PROMPT = buildPrompt(names);
  document.getElementById("ccPrompt").value = CC_PROMPT;
}

function setConnected(value) {
  connected = value;
  document.querySelectorAll("[data-auth-required]").forEach((element) => {
    element.disabled = !value;
  });
  authStatus.textContent = value ? "已通过应用层认证" : "尚未连接";
  authStatus.className = value ? "ok" : "muted";
  if (!value) {
    INBOX = "";
    applyPrompt([]);
  }
}

function authHeaders(initial) {
  const headers = new Headers(initial || {});
  const token = localStorage.getItem(TOKEN_KEY) || "";
  if (token) headers.set("authorization", "Bearer " + token);
  return headers;
}

async function apiFetch(url, options) {
  const request = options || {};
  const response = await fetch(url, { ...request, headers: authHeaders(request.headers) });
  if (response.status === 401) setConnected(false);
  return response;
}

const ERROR_TEXT = {
  no_files: "没有文件被保存（可能选了空文件）",
  server_error: "Mac 上处理出错，没有返回存储结果",
};

function describeFailed(failed) {
  return (failed || []).map((item) => item.name + "（" + (item.code === "empty_file" ? "空文件" : item.code) + "）").join(", ");
}

// What the response says is in the inbox now, from its saved and failed
// lists. null when the response carries no such lists.
function describeOutcome(data) {
  if (!data || !Array.isArray(data.saved) || !Array.isArray(data.failed)) return null;
  const parts = [data.saved.length
    ? "已存上 " + data.saved.length + " 个：" + data.saved.map((item) => item.name).join(", ")
    : "一个都没存上"];
  if (data.failed.length) parts.push("没存上 " + data.failed.length + " 个：" + describeFailed(data.failed));
  return parts.join("；");
}

async function responseData(response) {
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text || response.statusText };
  }
  if (!response.ok) {
    const outcome = describeOutcome(data);
    throw new Error((outcome || ERROR_TEXT[data.error] || data.error || response.statusText) + " (HTTP " + response.status + ")");
  }
  return data;
}

async function connect() {
  const entered = tokenInput.value.trim();
  if (entered) localStorage.setItem(TOKEN_KEY, entered);
  tokenInput.value = "";

  try {
    const response = await apiFetch("/api/items");
    const data = await responseData(response);
    INBOX = data.inbox;
    setConnected(true);
    applyPrompt([]);
    log(APP_VERSION + " ready, inbox: " + data.inbox + ", recent items: " + data.items.length, "ok");
  } catch (err) {
    setConnected(false);
    log("认证失败: " + err.message, "bad");
  }
}

function log(message, cls) {
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = "[" + new Date().toLocaleTimeString() + "] " + message;
  logEl.prepend(line);
}

function updateCaps() {
  const caps = [
    "secureContext=" + window.isSecureContext,
    "fileInput=true",
    "cameraCapture=" + Boolean(document.createElement("input").capture !== undefined),
  ];
  document.getElementById("caps").textContent = caps.join(" / ");
}

async function upload(kind, files) {
  if (!connected) throw new Error("请先输入 Token 并连接");
  if (!files || !files.length) return;
  const form = new FormData();
  form.append("kind", kind);
  for (const file of files) form.append("file", file, file.name || (kind + ".bin"));
  return uploadForm(form);
}

async function uploadForm(form) {
  const res = await apiFetch("/api/upload", {
    method: "POST",
    body: form,
  });
  // 200 and 207 land here, and both always carry at least one saved item;
  // every other status was thrown by responseData with its own wording.
  const data = await responseData(res);
  const names = data.saved.map((item) => item.name);
  const failed = describeFailed(data.failed);
  applyPrompt(names);
  log("上传成功: " + names.join(", "), "ok");
  if (failed) log("部分文件没存上：" + failed, "bad");
  log("下一步：复制下面已更新的收件箱指令（已含本次文件名）。");
  return data;
}

document.getElementById("copyPrompt").onclick = async () => {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(CC_PROMPT);
    } else {
      const prompt = document.getElementById("ccPrompt");
      prompt.focus();
      prompt.select();
      document.execCommand("copy");
    }
    log("已复制收件箱指令", "ok");
  } catch (err) {
    log("复制失败，手动选中那段文字复制即可: " + err.message, "bad");
  }
};

document.getElementById("connect").onclick = connect;
tokenInput.onkeydown = (event) => {
  if (event.key === "Enter") connect();
};
document.getElementById("forgetToken").onclick = () => {
  localStorage.removeItem(TOKEN_KEY);
  tokenInput.value = "";
  setConnected(false);
  log("已清除本机保存的 Token");
};

document.getElementById("photo").onchange = (event) => upload("photo", event.target.files).catch((err) => log("照片上传失败: " + err.message, "bad"));
document.getElementById("files").onchange = (event) => upload("file", event.target.files).catch((err) => log("文件上传失败: " + err.message, "bad"));

document.getElementById("sendText").onclick = async () => {
  const el = document.getElementById("textInput");
  const text = el.value.trim();
  if (!text) { log("文字是空的，先输入点内容", "bad"); return; }
  try {
    const res = await apiFetch("/api/text", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    });
    const data = await responseData(res);
    applyPrompt(data.saved.map((item) => item.name));
    log("文字已发送: " + data.saved[0].name + " (" + data.saved[0].size + " bytes)", "ok");
    log("下一步：复制下面已更新的收件箱指令（已含本次文件名）。");
    el.value = "";
  } catch (err) {
    log("文字发送失败: " + err.message, "bad");
  }
};

updateCaps();
document.getElementById("ccPrompt").value = CC_PROMPT;
if (localStorage.getItem(TOKEN_KEY)) connect();
</script>
</body>
</html>`;
}

function errorCode(err) {
  return err && typeof err.code === "string" && /^E[A-Z0-9]+$/.test(err.code) ? err.code : "unknown";
}

function removeQuietly(filePath) {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Already gone or never created.
  }
}

// Writes one item (data file + .meta record). Returns null on success or the
// error code on failure. On failure only this item's own pieces are removed,
// so no half-written file stays behind; items saved earlier are untouched.
// "wx" never overwrites, so a cleanup can only remove what this call wrote.
function storeItem(dataPath, metaPath, data, meta) {
  let stage = "data";
  try {
    fs.writeFileSync(dataPath, data, { flag: "wx" });
    stage = "meta";
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), { flag: "wx" });
    return null;
  } catch (err) {
    if (stage === "meta" || err.code !== "EEXIST") removeQuietly(dataPath);
    if (stage === "meta" && err.code !== "EEXIST") removeQuietly(metaPath);
    return errorCode(err);
  }
}

// One response shape for every write endpoint. saved lists what is in the
// inbox now; failed lists what is not, with the reason. All saved: 200.
// Some saved: 207 partial_failure. None saved: 500 server_error.
function storeResult(res, saved, failed) {
  if (failed.length === 0) return json(res, 200, { ok: true, saved, failed });
  if (saved.length > 0) return json(res, 207, { ok: false, error: "partial_failure", saved, failed });
  return json(res, 500, { ok: false, error: "server_error", saved, failed });
}

// Logs a failed write by stored file name and error code only; the inbox
// path stays out of the log.
function logWriteFailure(logger, name, code) {
  logger.log(`${new Date().toISOString()} write failed: ${name} ${code}`);
}

async function handlePost(req, res, pathname, config, logger = console) {
  const metaDir = path.join(config.inbox, ".meta");
  try {
    if (pathname === "/api/upload") {
      // 早拒：超限的上传不必收完整个 body 再报错
      const declared = Number(req.headers["content-length"] || 0);
      if (declared > config.maxBody) {
        return json(
          res,
          413,
          { error: `body_too_large_${Math.round(config.maxBody / 1024 / 1024)}MB_limit` },
          { connection: "close" },
        );
      }

      const body = await readBody(req, config.maxBody);
      const parsed = parseMultipart(req, body);
      const kind = safeName(parsed.fields.kind || "upload");

      // 任意文件类型都收（File Drop 不该只接受图片/音视频）。
      // 逐个写入；某个文件写失败时只清掉它自己写了一半的部分，已存好的不删，
      // 响应如实列出哪些存了、哪些没存上及原因。空文件不存，也不再悄悄丢掉：
      // 和正常文件混传时列进 failed（empty_file）；全是空文件仍回 400 no_files。
      if (!parsed.files.some((file) => file.data.length)) return json(res, 400, { error: "no_files" });
      const saved = [];
      const failed = [];

      for (const file of parsed.files) {
        if (!file.data.length) {
          failed.push({ name: file.filename, error: "empty_file", code: "empty_file" });
          continue;
        }
        const id = `${nowStamp()}_${kind}_${crypto.randomBytes(4).toString("hex")}`;
        const name = `${id}_${file.filename}`;
        const code = storeItem(path.join(config.inbox, name), path.join(metaDir, `${name}.json`), file.data, {
          id,
          kind,
          originalName: file.originalName,
          name,
          mime: file.mime,
          size: file.data.length,
          receivedAt: new Date().toISOString(),
          remote: clientKey(req, config.trustProxy),
          userAgent: req.headers["user-agent"] || "",
        });
        if (code) {
          logWriteFailure(logger, name, code);
          failed.push({ name: file.filename, error: "write_failed", code });
        }
        else saved.push({ name, mime: file.mime, size: file.data.length });
      }

      return storeResult(res, saved, failed);
    }

    if (pathname === "/api/text") {
      const textLimit = Math.min(config.maxBody, 5 * 1024 * 1024);
      const declared = Number(req.headers["content-length"] || 0);
      if (declared > textLimit) {
        return json(
          res,
          413,
          { error: `body_too_large_${Math.round(textLimit / 1024 / 1024)}MB_limit` },
          { connection: "close" },
        );
      }

      const body = await readBody(req, textLimit);
      let text = "";
      const ct = (req.headers["content-type"] || "").toLowerCase();
      if (ct.includes("application/json")) {
        let parsed;
        try { parsed = JSON.parse(body.toString("utf8")); } catch { parsed = undefined; }
        const value = parsed !== null && typeof parsed === "object" ? parsed.text : undefined;
        // Objects, arrays, numbers and booleans used to be stringified and
        // stored ("[object Object]"); only a string is text.
        if (value !== undefined && value !== null && typeof value !== "string") {
          return json(res, 400, { error: "text_must_be_string" });
        }
        text = value || "";
      } else if (ct.includes("application/x-www-form-urlencoded")) {
        text = new URLSearchParams(body.toString("utf8")).get("text") || "";
      } else {
        text = body.toString("utf8");
      }
      text = text.trim();
      if (!text) return json(res, 400, { error: "empty_text" });

      const id = `${nowStamp()}_text_${crypto.randomBytes(4).toString("hex")}`;
      const name = `${id}.txt`;
      const size = Buffer.byteLength(text, "utf8");
      const code = storeItem(path.join(config.inbox, name), path.join(metaDir, `${name}.json`), Buffer.from(text, "utf8"), {
        id,
        kind: "text",
        name,
        mime: "text/plain",
        size,
        receivedAt: new Date().toISOString(),
        remote: clientKey(req, config.trustProxy),
        userAgent: req.headers["user-agent"] || "",
      });
      if (code) {
        logWriteFailure(logger, name, code);
        return storeResult(res, [], [{ name: "text", error: "write_failed", code }]);
      }
      return storeResult(res, [{ name, mime: "text/plain", size }], []);
    }

    notFound(res);
  } catch (err) {
    if (res.headersSent || res.destroyed) return;
    const status = err.statusCode || 500;
    const headers = status === 413 ? { connection: "close" } : {};
    json(res, status, { error: status >= 500 ? "server_error" : (err.message || "bad_request") }, headers);
  }
}

function createBridge(config, logger = console) {
  validateConfig(config);
  const metaDir = path.join(config.inbox, ".meta");
  fs.mkdirSync(config.inbox, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });

  const limiter = createRateLimiter({
    windowMs: config.rateWindowMs,
    max: config.rateMax,
    trustProxy: config.trustProxy,
  });

  const handler = async (req, res) => {
    try {
      let url;
      try {
        url = new URL(req.url, "http://localhost");
      } catch {
        // A request-target WHATWG URL cannot parse ("//", "http://[::1") is a
        // client error. Log one line without the target (it may carry a
        // ?token=) and without a stack trace.
        logger.log(`${new Date().toISOString()} ${req.method} unparseable request target ${clientKey(req, config.trustProxy)}`);
        return json(res, 400, { error: "bad_request" }, { connection: "close" });
      }
      logger.log(`${new Date().toISOString()} ${req.method} ${url.pathname} ${clientKey(req, config.trustProxy)}`);

      if (!isAllowedHost(req, config)) {
        // hostnameFromHeader only returns [a-z0-9.:-], so a hostile Host
        // header cannot inject anything into this line.
        const refused = hostnameFromHeader(req.headers.host) || "(missing or malformed Host)";
        logger.log(`${new Date().toISOString()} refused host ${refused}: to allow it, add it to ALLOWED_HOSTS`);
        return forbidden(res, "host_not_allowed");
      }
      if (!isAllowedOrigin(req, config)) return forbidden(res, "origin_not_allowed");

      if (req.method === "GET" && url.pathname === "/") return html(res, page(config.maxBody));
      if (req.method === "GET" && url.pathname === "/api/health") {
        return json(res, 200, { ok: true, version: APP_VERSION });
      }

      if (url.pathname.startsWith("/api/")) {
        if (!limiter.check(req)) return json(res, 429, { error: "rate_limited" }, { connection: "close" });
        if (!checkToken(req, config.token)) return unauthorized(res);
      }

      if (req.method === "GET" && url.pathname === "/api/items") {
        return json(res, 200, { ok: true, inbox: config.inbox, items: latestItems(config.inbox) });
      }
      if (req.method === "POST") return handlePost(req, res, url.pathname, config, logger);
      notFound(res);
    } catch (err) {
      // 任何 GET 处理异常都不该掀翻常驻进程（KeepAlive 会重启，但崩溃-重启循环本身是隐患）
      logger.error(`${new Date().toISOString()} handler error ${req.method}: ${err && err.message}`);
      if (!res.headersSent) json(res, 500, { error: "server_error" });
    }
  };

  function makeServer() {
    const server = http.createServer(handler);
    // 大文件经 Tailscale 慢速上传可能超过 Node 默认 5min requestTimeout 被掐断。
    server.requestTimeout = 0;
    // Headers do not contain the large body; keep a finite limit to avoid slow-header connection pinning.
    server.headersTimeout = 60_000;
    return server;
  }

  return { config, handler, limiter, makeServer };
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve) => {
    server.close(() => resolve());
    // server.close() stops new accepts but waits for active requests. Startup
    // rollback must finish even if traffic reached an earlier HOST before a
    // later bind failed, otherwise the process remains alive in a partial
    // state and launchd never gets the nonzero exit.
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  });
}

async function startServers(config = loadConfig(), logger = console) {
  const bridge = createBridge(config, logger);
  const servers = [];

  try {
    for (const host of config.hosts) {
      const server = bridge.makeServer();
      servers.push(server);
      await listen(server, config.port, host);
      logger.log(`Phone File Drop listening on http://${host}:${config.port}`);
      logger.log(`Saving uploads to ${config.inbox}`);
    }
  } catch (err) {
    logger.error(`listen failed; closing every listener: ${err.message}`);
    await Promise.all(servers.map(closeServer));
    throw err;
  }

  return servers;
}

if (require.main === module) {
  startServers().catch((err) => {
    console.error(`startup refused: ${err.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  APP_VERSION,
  allowedHostsProblem,
  checkToken,
  clientKey,
  closeServer,
  createBridge,
  createRateLimiter,
  isAllowedHost,
  isAllowedOrigin,
  isLoopbackHost,
  loadConfig,
  parseMultipart,
  readTokenFile,
  readBody,
  safeName,
  startServers,
  validateConfig,
};
