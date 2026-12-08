"use strict";

// Boundary and security tests: authentication on every endpoint, filename and
// path handling, body size and malformed input, and what responses expose.
//
// Suspected bugs are pinned in pairs: a `todo` test asserts the expected
// behaviour (it fails today and does not fail the run), and a normal test
// asserts the specific wrong behaviour seen today, so a fix turns that one red
// and both can be updated together.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { allowedHostsProblem, checkToken, createBridge, loadConfig, parseMultipart, safeName, validateConfig } = require("../server");

const TEST_TOKEN = "test-only-bridge-token-0123456789";

function quietLogger() {
  const lines = [];
  return { lines, log(message) { lines.push(String(message)); }, error(message) { lines.push(String(message)); } };
}

// Each test gets its own temp root; the inbox sits one level below it so that
// anything escaping the inbox would still land inside the temp root and be
// cleaned up, and the test can see it.
function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "phone-drop-boundary-"));
  return { root, inbox: path.join(root, "inbox") };
}

function config(inbox, overrides = {}) {
  return {
    ...loadConfig({
      HOSTS: "127.0.0.1",
      PORT: "0",
      INBOX: inbox,
      MAX_BODY: "1048576",
      BRIDGE_TOKEN: TEST_TOKEN,
      TRUST_PROXY: "false",
    }),
    // Most tests send more than the production 60/min; the limiter has its
    // own test with a small rateMax.
    rateMax: 10_000,
    ...overrides,
  };
}

async function withServer(overrides, fn) {
  const { root, inbox } = makeRoot();
  const logger = quietLogger();
  const cfg = config(inbox, overrides);
  const bridge = createBridge(cfg, logger);
  const server = bridge.makeServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    return await fn({ server, port: server.address().port, inbox, root, logger, config: cfg });
  } finally {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function request(port, { method = "GET", pathname = "/", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: pathname, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", reject);
    // A deadline so a server that never answers fails the test instead of
    // keeping the test process alive.
    req.setTimeout(5_000, () => req.destroy(new Error(`${method} ${pathname} got no response within 5000 ms`)));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

// Raw socket request for request-targets and headers that http.request would
// normalise or refuse to send.
function rawRequest(port, data, { waitMs = 400 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(data));
    let out = "";
    socket.on("data", (chunk) => { out += chunk; });
    socket.on("error", reject);
    socket.on("close", () => resolve(out));
    setTimeout(() => socket.destroy(), waitMs);
  });
}

function statusOf(raw) {
  const match = raw.match(/^HTTP\/1\.1 (\d{3})/);
  return match ? Number(match[1]) : null;
}

function auth(token = TEST_TOKEN) {
  return { authorization: `Bearer ${token}` };
}

// Builds a multipart body. Each part: { name, filename?, type?, data }.
// filename is written as raw bytes (latin1 of the UTF-8 encoding), the way
// browsers send it.
function multipart(parts, boundary = "phone-drop-test-boundary") {
  const chunks = [];
  for (const part of parts) {
    let disposition = `Content-Disposition: form-data; name="${part.name}"`;
    if (part.filename !== undefined) {
      disposition += `; filename="${Buffer.from(part.filename, "utf8").toString("latin1")}"`;
    }
    chunks.push(Buffer.from(`--${boundary}\r\n${disposition}\r\n`, "latin1"));
    if (part.type) chunks.push(Buffer.from(`Content-Type: ${part.type}\r\n`, "latin1"));
    chunks.push(Buffer.from("\r\n", "latin1"));
    chunks.push(Buffer.isBuffer(part.data) ? part.data : Buffer.from(String(part.data), "utf8"));
    chunks.push(Buffer.from("\r\n", "latin1"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, "latin1"));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

function upload(port, parts, headers = auth()) {
  const { body, contentType } = multipart(parts);
  return request(port, {
    method: "POST",
    pathname: "/api/upload",
    headers: { ...headers, "content-type": contentType, "content-length": String(body.length) },
    body,
  });
}

function dataFiles(inbox) {
  return fs.readdirSync(inbox).filter((name) => name !== ".meta");
}

// Every file anywhere under root, as paths relative to root.
function allFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out;
}

function assertInsideInbox(inbox, name) {
  const real = fs.realpathSync(path.join(inbox, name));
  const realInbox = fs.realpathSync(inbox);
  assert.equal(path.dirname(real), realInbox, `${name} must land directly in the inbox`);
}

// ---------------------------------------------------------------------------
// 1. Authentication
// ---------------------------------------------------------------------------

const PROTECTED = [
  { method: "GET", pathname: "/api/items" },
  { method: "POST", pathname: "/api/upload", contentType: "multipart/form-data; boundary=x", body: "--x--\r\n" },
  { method: "POST", pathname: "/api/text", contentType: "text/plain", body: "hello" },
  { method: "GET", pathname: "/api/does-not-exist" },
  { method: "PUT", pathname: "/api/upload" },
  { method: "DELETE", pathname: "/api/items" },
];

function protectedRequest(port, endpoint, headers) {
  const extra = endpoint.contentType ? { "content-type": endpoint.contentType } : {};
  return request(port, {
    method: endpoint.method,
    pathname: endpoint.pathname,
    headers: { ...extra, ...headers },
    body: endpoint.body,
  });
}

test("every /api endpoint except health rejects missing and malformed credentials", async () => {
  const flipped = TEST_TOKEN.slice(0, -1) + (TEST_TOKEN.endsWith("9") ? "8" : "9");
  const badHeaders = [
    ["no header", {}],
    ["empty bearer", { authorization: "Bearer " }],
    ["bearer only", { authorization: "Bearer" }],
    ["last char flipped", auth(flipped)],
    ["first char flipped", auth("T" + TEST_TOKEN.slice(1))],
    ["one char short", auth(TEST_TOKEN.slice(0, -1))],
    ["one char extra", auth(TEST_TOKEN + "0")],
    ["prefix of token", auth(TEST_TOKEN.slice(0, 8))],
    ["upper-cased token", auth(TEST_TOKEN.toUpperCase())],
    ["quoted token", { authorization: `Bearer "${TEST_TOKEN}"` }],
    ["no space after scheme", { authorization: `Bearer${TEST_TOKEN}` }],
    ["basic scheme", { authorization: `Basic ${Buffer.from(`u:${TEST_TOKEN}`).toString("base64")}` }],
    ["token scheme", { authorization: `Token ${TEST_TOKEN}` }],
    ["legacy header", { "x-bridge-token": TEST_TOKEN }],
    ["cookie", { cookie: `token=${TEST_TOKEN}` }],
    ["two tokens", { authorization: `Bearer ${TEST_TOKEN} ${TEST_TOKEN}` }],
  ];

  await withServer({}, async ({ port, inbox }) => {
    for (const endpoint of PROTECTED) {
      for (const [label, headers] of badHeaders) {
        const res = await protectedRequest(port, endpoint, headers);
        assert.equal(res.status, 401, `${endpoint.method} ${endpoint.pathname} with ${label}`);
        assert.match(res.headers["www-authenticate"], /^Bearer /);
        assert.deepEqual(JSON.parse(res.body), { error: "unauthorized" });
      }
    }
    assert.deepEqual(dataFiles(inbox), [], "no rejected request may write to the inbox");
  });
});

test("token in the query string is not accepted on any endpoint", async () => {
  await withServer({}, async ({ port, inbox }) => {
    for (const endpoint of PROTECTED) {
      for (const param of ["token", "access_token", "authorization"]) {
        const res = await protectedRequest(port, {
          ...endpoint,
          pathname: `${endpoint.pathname}?${param}=${TEST_TOKEN}`,
        }, {});
        assert.equal(res.status, 401, `${endpoint.method} ${endpoint.pathname}?${param}=`);
      }
    }
    assert.deepEqual(dataFiles(inbox), []);
  });
});

test("scheme is case-insensitive and whitespace around the token is tolerated", async () => {
  const accepted = [
    `Bearer ${TEST_TOKEN}`,
    `bearer ${TEST_TOKEN}`,
    `BEARER ${TEST_TOKEN}`,
    `bEaReR ${TEST_TOKEN}`,
    `Bearer   ${TEST_TOKEN}`,
    `Bearer\t${TEST_TOKEN}`,
    `Bearer ${TEST_TOKEN}   `,
    `Bearer ${TEST_TOKEN}\t`,
  ];
  await withServer({}, async ({ port }) => {
    for (const value of accepted) {
      const res = await request(port, { pathname: "/api/items", headers: { authorization: value } });
      assert.equal(res.status, 200, JSON.stringify(value));
    }
  });
  // Leading whitespace before the scheme is stripped by Node's header parser
  // before checkToken sees it; checkToken itself rejects it.
  assert.equal(checkToken({ headers: { authorization: ` Bearer ${TEST_TOKEN}` } }, TEST_TOKEN), false);
});

test("a valid token reaches every protected endpoint", async () => {
  await withServer({}, async ({ port }) => {
    const items = await request(port, { pathname: "/api/items", headers: auth() });
    assert.equal(items.status, 200);
    const text = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain" },
      body: "hello",
    });
    assert.equal(text.status, 200);
    const up = await upload(port, [{ name: "file", filename: "a.txt", data: "a" }]);
    assert.equal(up.status, 200);
    // Valid token on an unknown /api path or an unsupported method is 404, not 401.
    const unknown = await request(port, { pathname: "/api/does-not-exist", headers: auth() });
    assert.equal(unknown.status, 404);
    const put = await request(port, { method: "PUT", pathname: "/api/upload", headers: auth() });
    assert.equal(put.status, 404);
  });
});

test("health is public and leaks nothing but the version", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const res = await request(port, { pathname: "/api/health" });
    assert.equal(res.status, 200);
    assert.deepEqual(Object.keys(JSON.parse(res.body)).sort(), ["ok", "version"]);
    assert.equal(res.body.includes(inbox), false);
    // Only GET is public; other methods on health still need the token.
    const post = await request(port, { method: "POST", pathname: "/api/health" });
    assert.equal(post.status, 401);
  });
});

test("wrong tokens are rate limited per client", async () => {
  await withServer({ rateMax: 3 }, async ({ port }) => {
    const statuses = [];
    for (let i = 0; i < 5; i += 1) {
      const res = await request(port, { pathname: "/api/items", headers: auth("wrong-token") });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429]);
    // Once limited, even the right token waits out the window.
    const valid = await request(port, { pathname: "/api/items", headers: auth() });
    assert.equal(valid.status, 429);
  });
});

test("empty and whitespace-only token configuration", () => {
  // Whitespace-only BRIDGE_TOKEN is trimmed to empty, which means no auth.
  const blank = loadConfig({ HOSTS: "127.0.0.1", BRIDGE_TOKEN: "   ", INBOX: "/nonexistent" });
  assert.equal(blank.token, "");
  assert.doesNotThrow(() => validateConfig(blank));
  // ...and is refused as soon as any listen address is not loopback.
  for (const host of ["0.0.0.0", "::", "192.168.1.10", "100.64.0.1", "localhost.example"]) {
    assert.throws(
      () => validateConfig(loadConfig({ HOSTS: host, BRIDGE_TOKEN: "   ", INBOX: "/nonexistent" })),
      /at least 32 characters/,
      host,
    );
  }
  // Mixed loopback + non-loopback still needs the token.
  assert.throws(
    () => validateConfig(loadConfig({ HOSTS: "127.0.0.1,192.168.1.10", BRIDGE_TOKEN: "", INBOX: "/nonexistent" })),
    /at least 32 characters/,
  );
  // Surrounding whitespace in a real token is trimmed, not kept.
  assert.equal(loadConfig({ BRIDGE_TOKEN: `  ${TEST_TOKEN}\n` }).token, TEST_TOKEN);
  // checkToken with no expected token lets everything through (documented
  // loopback-only mode).
  assert.equal(checkToken({ headers: {} }, ""), true);
  assert.equal(checkToken({ headers: { authorization: "Bearer anything" } }, ""), true);
});

test("with no token configured, loopback mode serves every /api endpoint without auth", async () => {
  await withServer({ token: "" }, async ({ port, inbox }) => {
    const items = await request(port, { pathname: "/api/items" });
    assert.equal(items.status, 200);
    const text = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { "content-type": "text/plain" },
      body: "no-token mode",
    });
    assert.equal(text.status, 200);
    assert.equal(dataFiles(inbox).length, 1);
  });
});

// Fixed (was pinned in #1): no-token loopback mode had no Origin or Host
// check, so any web page open in a browser on the same Mac could write into
// the inbox with a plain form POST (no preflight for text/plain or
// multipart), and a DNS-rebinding page could read /api/items, which returns
// the absolute inbox path (and so the macOS user name). Both checks now run
// with and without a token.
async function crossOriginProbe(overrides) {
  return withServer(overrides, async ({ port, inbox }) => {
    const write = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: {
        ...(overrides.token === "" ? {} : auth()),
        "content-type": "text/plain",
        origin: "https://attacker.example",
        "sec-fetch-site": "cross-site",
      },
      body: "dropped by another site",
    });
    const read = await request(port, {
      pathname: "/api/items",
      headers: {
        ...(overrides.token === "" ? {} : auth()),
        host: `attacker.example:${port}`,
        origin: `http://attacker.example:${port}`,
      },
    });
    return { write, read, files: dataFiles(inbox), inbox };
  });
}

for (const [label, overrides] of [["no-token mode", { token: "" }], ["token mode", {}]]) {
  test(`${label} refuses cross-site writes and foreign Host headers`, async () => {
    const { write, read, files, inbox } = await crossOriginProbe(overrides);
    assert.equal(write.status, 403, write.body);
    assert.deepEqual(JSON.parse(write.body), { error: "origin_not_allowed" });
    assert.equal(write.headers.connection, "close");
    assert.deepEqual(files, []);
    assert.equal(read.status, 403, read.body);
    assert.deepEqual(JSON.parse(read.body), { error: "host_not_allowed" });
    assert.equal(read.body.includes(inbox), false);
  });
}

test("a refused Host is logged on the Mac with the name and how to allow it", async () => {
  await withServer({ token: "" }, async ({ port, logger }) => {
    const refusedLines = () => logger.lines.filter((line) => line.includes("refused host"));
    await rawRequest(port, `GET /api/health HTTP/1.1\r\nHost: localhost:${port}\r\nConnection: close\r\n\r\n`);
    assert.equal(refusedLines().length, 0, "an allowed Host logs nothing extra");

    const out = await rawRequest(port, `GET /api/health HTTP/1.1\r\nHost: Mac.local:${port}\r\nConnection: close\r\n\r\n`);
    assert.equal(statusOf(out), 403);
    assert.equal(refusedLines().length, 1);
    assert.match(refusedLines()[0], /refused host mac\.local: to allow it, add it to ALLOWED_HOSTS$/);

    // A Host that is not a plain name is logged as a placeholder, not echoed.
    await rawRequest(port, `GET / HTTP/1.1\r\nHost: evil"<script>:${port}\r\nConnection: close\r\n\r\n`);
    await rawRequest(port, "GET /api/items HTTP/1.0\r\n\r\n");
    const lines = refusedLines();
    assert.equal(lines.length, 3);
    for (const line of lines.slice(1)) {
      assert.match(line, /refused host \(missing or malformed Host\): to allow it, add it to ALLOWED_HOSTS$/);
      assert.equal(line.includes("<script>"), false);
    }
  });
});

test("only loopback spellings, listen addresses and ALLOWED_HOSTS pass the Host check", async () => {
  await withServer({ token: "" }, async ({ port }) => {
    const allowed = ["127.0.0.1", "127.0.0.2", "localhost", "LOCALHOST", "localhost.", "[::1]"];
    const refused = ["attacker.example", "127.0.0.1.attacker.example", "localhost.attacker.example",
      "0.0.0.0", "192.168.1.10", "x", "127.0.0.1@attacker.example", "[::1]x"];
    for (const host of allowed) {
      for (const pathname of ["/", "/api/health", "/api/items"]) {
        const out = await rawRequest(port, `GET ${pathname} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
        assert.equal(statusOf(out), 200, `${host} ${pathname}`);
      }
    }
    for (const host of refused) {
      for (const pathname of ["/", "/api/health", "/api/items"]) {
        const out = await rawRequest(port, `GET ${pathname} HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
        assert.equal(statusOf(out), 403, `${host} ${pathname}`);
      }
    }
    // Missing Host (HTTP/1.0) is refused too.
    const noHost = await rawRequest(port, "GET /api/items HTTP/1.0\r\n\r\n");
    assert.equal(statusOf(noHost.replace(/^HTTP\/1\.0/, "HTTP/1.1")), 403);
  });

  await withServer({ hosts: ["127.0.0.1", "100.64.0.7"], allowedHosts: ["mac.tail1234.ts.net"] }, async ({ port }) => {
    for (const host of ["100.64.0.7", "mac.tail1234.ts.net", "MAC.tail1234.ts.net"]) {
      const out = await rawRequest(port, `GET /api/health HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
      assert.equal(statusOf(out), 200, host);
    }
    const other = await rawRequest(port, `GET /api/health HTTP/1.1\r\nHost: other.tail1234.ts.net:${port}\r\nConnection: close\r\n\r\n`);
    assert.equal(statusOf(other), 403);
  });
});

test("a wildcard listener accepts this machine's interface addresses, not arbitrary IPs or names", () => {
  const { isAllowedHost } = require("../server");
  const cfg = { hosts: ["0.0.0.0"], allowedHosts: [] };
  const own = Object.values(os.networkInterfaces()).flat().filter(Boolean)
    .map((entry) => entry.address)
    .find((address) => net.isIPv4(address) && !address.startsWith("127."));
  if (own) assert.equal(isAllowedHost({ headers: { host: `${own}:8765` } }, cfg), true, own);
  assert.equal(isAllowedHost({ headers: { host: "127.0.0.1:8765" } }, cfg), true);
  assert.equal(isAllowedHost({ headers: { host: "203.0.113.250:8765" } }, cfg), false);
  assert.equal(isAllowedHost({ headers: { host: "attacker.example:8765" } }, cfg), false);
});

test("writes carrying a foreign or opaque Origin are refused; same-origin and Origin-less writes pass", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const post = (headers) => request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain", ...headers },
      body: "origin check",
    });
    for (const origin of [
      "https://attacker.example",
      "null",
      `http://127.0.0.1:${port + 1}`,
      `https://localhost:${port}`.replace("https", "ftp"),
      `http://localhost:${port}`,
      "not a url",
    ]) {
      const res = await post({ origin });
      assert.equal(res.status, 403, origin);
      assert.deepEqual(JSON.parse(res.body), { error: "origin_not_allowed" });
    }
    assert.deepEqual(dataFiles(inbox), []);

    assert.equal((await post({ origin: `http://127.0.0.1:${port}` })).status, 200);
    assert.equal((await post({})).status, 200);
    // Upload goes through the same check.
    const { body, contentType } = multipart([{ name: "file", filename: "o.txt", data: "o" }]);
    const crossUpload = await request(port, {
      method: "POST",
      pathname: "/api/upload",
      headers: { ...auth(), origin: "https://attacker.example", "content-type": contentType },
      body,
    });
    assert.equal(crossUpload.status, 403);
    // Reads are not origin-checked (a cross-origin page cannot read the
    // response without CORS headers, which are never sent).
    const read = await request(port, { pathname: "/api/items", headers: { ...auth(), origin: "https://attacker.example" } });
    assert.equal(read.status, 200);
    assert.equal(dataFiles(inbox).length, 2);
  });
});

test("behind a proxy that rewrites Host, writes from an ALLOWED_HOSTS origin pass", async () => {
  // The proxy forwards to 127.0.0.1:<port>, so Host is the loopback address
  // while the browser's Origin keeps the outside name.
  const proxied = (port, origin) => request(port, {
    method: "POST",
    pathname: "/api/text",
    headers: { ...auth(), "content-type": "text/plain", origin },
    body: "via proxy",
  });
  await withServer({ allowedHosts: ["mac.tail1234.ts.net"] }, async ({ port, inbox }) => {
    for (const origin of ["https://mac.tail1234.ts.net", "https://MAC.tail1234.ts.net", "http://mac.tail1234.ts.net:8443"]) {
      const res = await proxied(port, origin);
      assert.equal(res.status, 200, origin);
    }
    for (const origin of ["https://other.tail1234.ts.net", "https://mac.tail1234.ts.net.attacker.example", "null"]) {
      const res = await proxied(port, origin);
      assert.equal(res.status, 403, origin);
    }
    assert.equal(dataFiles(inbox).length, 3);
  });
  // Without the name in ALLOWED_HOSTS the same write is refused.
  await withServer({}, async ({ port }) => {
    assert.equal((await proxied(port, "https://mac.tail1234.ts.net")).status, 403);
  });
});

// Without a token the Origin check is the only thing between a web page and
// the inbox, so a name in ALLOWED_HOSTS must not let in every page served
// under that name: another local web server on mac.local:3000 is a different
// origin. With a token such a page still fails authentication, and the
// proxy's outside port cannot be known, so the port is not compared there.
test("without a token, an ALLOWED_HOSTS origin must also be this service's own scheme and port", async () => {
  const write = (port, host, origin) => request(port, {
    method: "POST",
    pathname: "/api/text",
    headers: { host, "content-type": "text/plain", origin },
    body: "no token",
  });
  await withServer({ token: "", allowedHosts: ["mac.local"] }, async ({ port, inbox }) => {
    const rewritten = `127.0.0.1:${port}`;
    const direct = `mac.local:${port}`;
    for (const [host, origin] of [
      [rewritten, "http://mac.local:3000"],
      [rewritten, "http://mac.local"],
      [rewritten, "https://mac.local"],
      [rewritten, `https://mac.local:${port}`],
      [direct, "http://mac.local:3000"],
    ]) {
      const res = await write(port, host, origin);
      assert.equal(res.status, 403, `${host} <- ${origin}`);
      assert.equal(JSON.parse(res.body).error, "origin_not_allowed");
    }
    assert.equal(dataFiles(inbox).length, 0);
    for (const [host, origin] of [
      [direct, `http://mac.local:${port}`],
      [rewritten, `http://mac.local:${port}`],
      [rewritten, `http://MAC.local:${port}`],
      // A proxy that keeps Host still matches on Host, as before.
      ["mac.local", "https://mac.local"],
    ]) {
      const res = await write(port, host, origin);
      assert.equal(res.status, 200, `${host} <- ${origin}`);
    }
    assert.equal(dataFiles(inbox).length, 4);
  });
});

test("ALLOWED_HOSTS is parsed, normalised and validated", () => {
  assert.deepEqual(loadConfig({ ALLOWED_HOSTS: " Mac.local , mac.tail1234.ts.net.,,[fd7a::1] " }).allowedHosts,
    ["mac.local", "mac.tail1234.ts.net", "fd7a::1"]);
  assert.deepEqual(loadConfig({}).allowedHosts, []);
  for (const bad of ["mac.local/x", "a b", "http://mac.local"]) {
    assert.throws(() => validateConfig(loadConfig({ ALLOWED_HOSTS: bad, INBOX: "/nonexistent" })), /ALLOWED_HOSTS/, bad);
  }
  // A value with a port loads but could never match, so startup refuses it
  // and says to list host names only. Bare IPv6 addresses still pass.
  for (const withPort of ["mac.local:8765", "Mac.local:8765", "100.64.0.7:8765", "[fd7a::1]:8765", "mac.local,mac.tail1234.ts.net:443"]) {
    assert.throws(() => validateConfig(loadConfig({ ALLOWED_HOSTS: withPort, INBOX: "/nonexistent" })),
      /ALLOWED_HOSTS.*port.*host names only/, withPort);
  }
  for (const ok of ["fd7a::1", "[fd7a:115c:a1e0::1]", "::1", "mac.local,100.64.0.7"]) {
    assert.doesNotThrow(() => validateConfig(loadConfig({ ALLOWED_HOSTS: ok, INBOX: "/nonexistent" })), ok);
  }
});

// Fixed (was pinned in #1): checkToken returned before its constant-time
// compare when the lengths differed, so response time depended on whether
// the guessed length was right. Both sides are now hashed to the same
// length before comparing. The test asserts behaviour, not the mechanism.
test("wrong tokens of any length are refused without throwing", () => {
  const check = (provided) => checkToken({ headers: { authorization: `Bearer ${provided}` } }, TEST_TOKEN);
  const sameLength = "y".repeat(TEST_TOKEN.length);
  for (const provided of ["x", "y".repeat(TEST_TOKEN.length - 1), sameLength, TEST_TOKEN.slice(0, -1) + "X",
    TEST_TOKEN + "0", "z".repeat(4096), "长".repeat(TEST_TOKEN.length)]) {
    assert.doesNotThrow(() => check(provided), provided.slice(0, 20));
    assert.equal(check(provided), false, provided.slice(0, 20));
  }
  assert.equal(check(TEST_TOKEN), true);
});

// Guards the mechanism itself: the behaviour test above also passes with the
// old early return, so this one checks that a constant-time compare runs
// exactly once whatever length was guessed.
function timingSafeEqualCalls(provided) {
  let calls = 0;
  const original = crypto.timingSafeEqual;
  crypto.timingSafeEqual = (a, b) => {
    calls += 1;
    return original(a, b);
  };
  try {
    const ok = checkToken({ headers: { authorization: `Bearer ${provided}` } }, TEST_TOKEN);
    return { ok, calls };
  } finally {
    crypto.timingSafeEqual = original;
  }
}

test("token comparison does constant-time work whatever the provided length", () => {
  assert.deepEqual(timingSafeEqualCalls("x"), { ok: false, calls: 1 }, "shorter token");
  assert.deepEqual(timingSafeEqualCalls(TEST_TOKEN + "0"), { ok: false, calls: 1 }, "longer token");
  assert.deepEqual(timingSafeEqualCalls("y".repeat(TEST_TOKEN.length)), { ok: false, calls: 1 }, "same length");
  assert.deepEqual(timingSafeEqualCalls(TEST_TOKEN), { ok: true, calls: 1 }, "right token");
});

// Fixed (was pinned in #1): an unauthenticated request that declared a large
// body got its 401 at once, but the connection stayed open for as long as
// the client kept trickling body bytes, because requestTimeout is 0 and
// nothing closed the socket after the rejection.
function unauthHeldOpen(port, holdMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(
        "POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1\r\n" +
        "Content-Type: multipart/form-data; boundary=b\r\nContent-Length: 900000\r\n\r\nabc",
      );
    });
    let response = "";
    let closed = false;
    socket.on("data", (chunk) => { response += chunk; });
    socket.on("error", () => {});
    socket.on("close", () => { closed = true; });
    const trickle = setInterval(() => { if (!socket.destroyed) socket.write("x"); }, 200);
    setTimeout(() => {
      clearInterval(trickle);
      const stillOpen = !closed;
      socket.destroy();
      resolve({ status: statusOf(response), stillOpen, response });
    }, holdMs);
    socket.on("error", reject);
  });
}

test("a rejected unauthenticated upload does not keep its connection", async () => {
  await withServer({}, async ({ port }) => {
    const { status, stillOpen, response } = await unauthHeldOpen(port, 1500);
    assert.equal(status, 401);
    assert.match(response, /connection: close/i);
    assert.equal(stillOpen, false, "server should close the socket after rejecting");
  });
});

test("rate-limited requests also close their connection", async () => {
  await withServer({ rateMax: 1 }, async ({ port }) => {
    await request(port, { pathname: "/api/items", headers: auth() });
    const limited = await request(port, { pathname: "/api/items", headers: auth() });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.connection, "close");
  });
});

// ---------------------------------------------------------------------------
// 2. Filenames and paths
// ---------------------------------------------------------------------------

const HOSTILE_NAMES = [
  "../../escape.txt",
  "../../../../../../../../tmp/escape.txt",
  "/etc/passwd",
  "/absolute/path/name.txt",
  "..\\..\\windows-escape.txt",
  "C:\\Windows\\system.ini",
  "a/../../b.txt",
  "nul\u0000byte.txt",
  "trailing-nul.txt\u0000.jpg",
  "line\r\nbreak.txt",
  ".",
  "..",
  "...",
  "./.",
  ".hidden",
  ".meta",
  "..hidden",
  "x".repeat(400) + ".txt",
  "长".repeat(300) + ".txt",
  "   ",
  "\t \t",
  "😀😀😀",
  "照片 2026-12-08.jpg",
  "%2e%2e%2fencoded.txt",
  "con.txt",
  "a:b.txt",
];

test("hostile filenames always land directly inside the inbox", async () => {
  await withServer({}, async ({ port, inbox, root }) => {
    for (const filename of HOSTILE_NAMES) {
      const res = await upload(port, [{ name: "file", filename, data: "payload" }]);
      assert.equal(res.status, 200, JSON.stringify(filename));
      const saved = JSON.parse(res.body).saved;
      assert.equal(saved.length, 1, JSON.stringify(filename));
      const name = saved[0].name;
      assert.doesNotMatch(name, /[/\\\u0000-\u001f]/, `${JSON.stringify(filename)} -> ${name}`);
      assert.equal(name.startsWith("."), false);
      assert.ok(Buffer.byteLength(name) <= 240, `${name.length} bytes`);
      assertInsideInbox(inbox, name);
      assert.equal(fs.readFileSync(path.join(inbox, name), "utf8"), "payload");
      // Metadata sits in .meta and keeps the (control-stripped) original name.
      const meta = JSON.parse(fs.readFileSync(path.join(inbox, ".meta", `${name}.json`), "utf8"));
      assert.doesNotMatch(meta.originalName, /[\u0000-\u001f]/);
    }
    // Nothing was written outside the inbox.
    const outside = allFiles(root).filter((rel) => !rel.startsWith(`inbox${path.sep}`));
    assert.deepEqual(outside, []);
  });
});

test("the kind field cannot steer the stored name outside the inbox", async () => {
  await withServer({}, async ({ port, inbox, root }) => {
    for (const kind of ["../../kind-escape", "/abs/kind", "..\\..\\kind", "..", ".meta", "k".repeat(300), "😀"]) {
      const res = await upload(port, [
        { name: "kind", data: kind },
        { name: "file", filename: "f.txt", data: "k" },
      ]);
      assert.equal(res.status, 200, kind);
      const name = JSON.parse(res.body).saved[0].name;
      assert.doesNotMatch(name, /[/\\]/);
      assertInsideInbox(inbox, name);
      assert.ok(Buffer.byteLength(`${name}.json`) <= 255, `${name.length} chars`);
    }
    const outside = allFiles(root).filter((rel) => !rel.startsWith(`inbox${path.sep}`));
    assert.deepEqual(outside, []);
  });
});

test("the longest possible stored name still fits the 255-byte filename limit", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const res = await upload(port, [
      { name: "kind", data: "k".repeat(500) },
      { name: "file", filename: "f".repeat(500), data: "x" },
    ]);
    assert.equal(res.status, 200);
    const name = JSON.parse(res.body).saved[0].name;
    assert.ok(Buffer.byteLength(`${name}.json`) <= 255, `${Buffer.byteLength(`${name}.json`)} bytes`);
    assert.ok(fs.existsSync(path.join(inbox, ".meta", `${name}.json`)));
  });
});

test("the same filename uploaded twice is kept twice, never overwritten", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const first = await upload(port, [{ name: "file", filename: "same.txt", data: "first" }]);
    const second = await upload(port, [{ name: "file", filename: "same.txt", data: "second" }]);
    const both = await upload(port, [
      { name: "file", filename: "same.txt", data: "third" },
      { name: "file", filename: "same.txt", data: "fourth" },
    ]);
    const names = [first, second, both].flatMap((res) => JSON.parse(res.body).saved.map((item) => item.name));
    assert.equal(new Set(names).size, 4);
    const contents = names.map((name) => fs.readFileSync(path.join(inbox, name), "utf8")).sort();
    assert.deepEqual(contents, ["first", "fourth", "second", "third"]);
  });
});

test("safeName and parseMultipart edge cases", () => {
  assert.equal(safeName(""), "upload.bin");
  assert.equal(safeName(undefined), "upload.bin");
  assert.equal(safeName("."), "upload.bin");
  assert.equal(safeName(".."), "upload.bin");
  assert.equal(safeName("a/.."), "upload.bin");
  assert.equal(safeName("..\\.."), "upload.bin");
  assert.equal(safeName("/"), "upload.bin");
  assert.equal(safeName("dir/"), "dir");
  assert.equal(safeName("   "), "_");
  assert.equal(safeName("😀"), "_");
  assert.equal(safeName("a\u0000b"), "a_b");
  assert.equal(safeName("x".repeat(1000)).length, 100);
  for (const name of HOSTILE_NAMES) {
    const out = safeName(name);
    assert.match(out, /^[A-Za-z0-9._-]{1,100}$/, JSON.stringify(name));
    assert.notEqual(out, ".");
    assert.notEqual(out, "..");
  }

  // A part with an empty filename is treated as a plain field, not a file.
  const { body, contentType } = multipart([{ name: "file", filename: "", data: "ignored" }]);
  const parsed = parseMultipart({ headers: { "content-type": contentType } }, body);
  assert.equal(parsed.files.length, 0);

  // originalName strips control characters and is bounded.
  const long = multipart([{ name: "file", filename: `a\u0001b${"z".repeat(800)}`, data: "x" }]);
  const parsedLong = parseMultipart({ headers: { "content-type": long.contentType } }, long.body);
  assert.equal(parsedLong.files[0].originalName.length, 500);
  assert.equal(parsedLong.files[0].originalName.startsWith("ab"), true);
});

// ---------------------------------------------------------------------------
// 3. Size and format
// ---------------------------------------------------------------------------

test("uploads and text over the limit get 413 and write nothing", async () => {
  await withServer({ maxBody: 64 * 1024 }, async ({ port, inbox }) => {
    const big = Buffer.alloc(70 * 1024, 0x61);
    const declared = await upload(port, [{ name: "file", filename: "big.bin", data: big }]);
    assert.equal(declared.status, 413);
    assert.equal(declared.headers.connection, "close");
    assert.match(JSON.parse(declared.body).error, /^body_too_large_/);

    // Chunked (no Content-Length) bodies are cut off by the streaming limit.
    const { body, contentType } = multipart([{ name: "file", filename: "big.bin", data: big }]);
    const chunked = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        method: "POST",
        path: "/api/upload",
        headers: { ...auth(), "content-type": contentType, "transfer-encoding": "chunked" },
        agent: false,
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", (err) => (err.code === "ECONNRESET" || err.code === "EPIPE" ? resolve("reset") : reject(err)));
      req.setTimeout(5_000, () => req.destroy(new Error("no answer to the oversized chunked upload")));
      for (let i = 0; i < body.length; i += 8192) req.write(body.subarray(i, i + 8192));
      req.end();
    });
    assert.ok(chunked === 413 || chunked === "reset", String(chunked));

    // Text has its own 5 MB cap, never above maxBody.
    const text = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain" },
      body: "t".repeat(70 * 1024),
    });
    assert.equal(text.status, 413);
    assert.deepEqual(dataFiles(inbox), []);
  });
});

test("a body exactly at the limit is accepted", async () => {
  await withServer({ maxBody: 4096 }, async ({ port, inbox }) => {
    const empty = multipart([{ name: "file", filename: "edge.bin", data: "" }]);
    const overhead = empty.body.length;
    const res = await upload(port, [{ name: "file", filename: "edge.bin", data: Buffer.alloc(4096 - overhead, 0x62) }]);
    assert.equal(res.status, 200);
    assert.equal(dataFiles(inbox).length, 1);
  });
});

test("an upload cut off mid-body leaves no file and the server keeps serving", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const { body, contentType } = multipart([
      { name: "file", filename: "complete.txt", data: "first file is complete" },
      { name: "file", filename: "partial.txt", data: "p".repeat(2000) },
    ]);
    const cut = body.subarray(0, body.length - 500);
    await rawRequest(port, Buffer.concat([
      Buffer.from(
        `POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TEST_TOKEN}\r\n` +
        `Content-Type: ${contentType}\r\nContent-Length: ${body.length}\r\n\r\n`,
        "latin1",
      ),
      cut,
    ]), { waitMs: 300 });
    // Give the server a moment to notice the closed socket.
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(dataFiles(inbox), [], "nothing, not even the complete first part, is written");
    assert.deepEqual(fs.readdirSync(path.join(inbox, ".meta")), []);
    const health = await request(port, { pathname: "/api/health" });
    assert.equal(health.status, 200);
  });
});

test("Content-Length shorter than the body never yields a truncated file", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const { body, contentType } = multipart([{ name: "file", filename: "short.txt", data: "0123456789".repeat(20) }]);
    for (const shortBy of [1, 10, 50, body.length - 20]) {
      const out = await rawRequest(port, Buffer.concat([
        Buffer.from(
          `POST /api/upload HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TEST_TOKEN}\r\n` +
          `Content-Type: ${contentType}\r\nContent-Length: ${body.length - shortBy}\r\n\r\n`,
          "latin1",
        ),
        body,
      ]));
      assert.ok(statusOf(out) === 200 || statusOf(out) === 400, `shortBy ${shortBy}: ${out.slice(0, 40)}`);
    }
    for (const name of dataFiles(inbox)) {
      assert.equal(fs.readFileSync(path.join(inbox, name), "utf8"), "0123456789".repeat(20), "a stored file must be whole");
    }
  });
});

test("malformed multipart input is answered without crashing", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const cases = [
      ["no boundary", "multipart/form-data", "anything", 400],
      ["empty boundary", "multipart/form-data; boundary=", "anything", 400],
      // Nothing stored means no 200: each of these parses to zero files.
      ["boundary not in body", "multipart/form-data; boundary=zzz", "no delimiters here", 400],
      ["only closing delimiter", "multipart/form-data; boundary=b", "--b--\r\n", 400],
      ["LF-only line endings", "multipart/form-data; boundary=b",
        "--b\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\n\nx\n--b--\n", 400],
      ["part without headers", "multipart/form-data; boundary=b", "--b\r\n\r\nx\r\n--b--\r\n", 400],
      ["no closing delimiter", "multipart/form-data; boundary=b",
        "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.txt\"\r\n\r\nx", 400],
      ["only an empty file", "multipart/form-data; boundary=b",
        "--b\r\nContent-Disposition: form-data; name=\"file\"; filename=\"e.txt\"\r\n\r\n\r\n--b--\r\n", 400],
      ["quoted boundary", "multipart/form-data; boundary=\"q q\"",
        "--q q\r\nContent-Disposition: form-data; name=\"file\"; filename=\"q.txt\"\r\n\r\nq\r\n--q q--\r\n", 200],
      ["not multipart at all", "application/json", "{\"a\":1}", 400],
      ["binary junk", "multipart/form-data; boundary=b", Buffer.from([0, 255, 13, 10, 45, 45, 98, 0, 1, 2]), 400],
    ];
    for (const [label, contentType, body, expected] of cases) {
      const res = await request(port, {
        method: "POST",
        pathname: "/api/upload",
        headers: { ...auth(), "content-type": contentType },
        body,
      });
      assert.equal(res.status, expected, label);
      assert.notEqual(res.status, 500, label);
      if (expected === 400 && label !== "not multipart at all" && !label.includes("boundary")) {
        assert.deepEqual(JSON.parse(res.body), { error: "no_files" }, label);
      }
    }
    // Only the well-formed quoted-boundary case stores a file. The part with
    // no closing delimiter is dropped as incomplete.
    const stored = dataFiles(inbox);
    assert.equal(stored.length, 1, stored.join(","));
    assert.match(stored[0], /_q\.txt$/);
  });
});

test("many files in one request are all stored under distinct names", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const parts = Array.from({ length: 300 }, (_, i) => ({ name: "file", filename: `n${i}.txt`, data: String(i) }));
    const res = await upload(port, parts);
    assert.equal(res.status, 200);
    const saved = JSON.parse(res.body).saved;
    assert.equal(saved.length, 300);
    assert.equal(new Set(saved.map((item) => item.name)).size, 300);
    assert.equal(dataFiles(inbox).length, 300);
  });
});

// Empty files mixed with normal ones used to vanish silently: the response said
// 200 with one fewer item and nothing named the missing file. They are now
// listed in failed with code empty_file, and nothing zero-byte is written.
test("an empty file sent with normal files is reported in failed as empty_file", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const res = await upload(port, [
      { name: "file", filename: "empty.txt", data: "" },
      { name: "file", filename: "full.txt", data: "x" },
      { name: "file", filename: "also-empty.bin", data: "" },
    ]);
    assert.equal(res.status, 207);
    const body = JSON.parse(res.body);
    assert.equal(body.error, "partial_failure");
    assert.deepEqual(body.saved.map((item) => item.name.replace(/^.*_/, "")), ["full.txt"]);
    assert.deepEqual(body.failed, [
      { name: "empty.txt", error: "empty_file", code: "empty_file" },
      { name: "also-empty.bin", error: "empty_file", code: "empty_file" },
    ]);
    assert.deepEqual(dataFiles(inbox), body.saved.map((item) => item.name));
    assert.equal(fs.readdirSync(path.join(inbox, ".meta")).length, 1);

    // Only empty files: still 400 no_files, nothing written.
    const onlyEmpty = await upload(port, [
      { name: "file", filename: "a.txt", data: "" },
      { name: "file", filename: "b.txt", data: "" },
    ]);
    assert.equal(onlyEmpty.status, 400);
    assert.deepEqual(JSON.parse(onlyEmpty.body), { error: "no_files" });
    assert.equal(dataFiles(inbox).length, 1);
  });
});

test("text endpoint: empty, whitespace, invalid JSON, form and oversized inputs", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const post = (contentType, body) => request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), ...(contentType ? { "content-type": contentType } : {}) },
      body,
    });
    for (const [contentType, body] of [
      ["text/plain", ""],
      ["text/plain", "   \n\t  "],
      ["application/json", ""],
      ["application/json", "{not json"],
      ["application/json", "{}"],
      ["application/json", "{\"text\":\"   \"}"],
      ["application/json", "{\"text\":null}"],
      ["application/json", "null"],
      ["application/x-www-form-urlencoded", "other=1"],
      ["application/x-www-form-urlencoded", "text="],
      [undefined, ""],
    ]) {
      const res = await post(contentType, body);
      assert.equal(res.status, 400, `${contentType} ${JSON.stringify(body)}`);
      assert.deepEqual(JSON.parse(res.body), { error: "empty_text" });
    }
    assert.deepEqual(dataFiles(inbox), []);

    const form = await post("application/x-www-form-urlencoded", "text=%E4%BD%A0%E5%A5%BD+world");
    assert.equal(form.status, 200);
    const unicode = await post("application/json; charset=utf-8", JSON.stringify({ text: "  多行\n文字 😀  " }));
    assert.equal(unicode.status, 200);
    const names = [form, unicode].map((res) => JSON.parse(res.body).saved[0].name);
    assert.equal(fs.readFileSync(path.join(inbox, names[0]), "utf8"), "你好 world");
    assert.equal(fs.readFileSync(path.join(inbox, names[1]), "utf8"), "多行\n文字 😀");
    for (const name of names) assertInsideInbox(inbox, name);
  });
});

test("text up to the 5 MB cap is accepted and stored whole", async () => {
  await withServer({ maxBody: 8 * 1024 * 1024 }, async ({ port, inbox }) => {
    const text = "长".repeat(1024 * 1024); // 3 MB of UTF-8
    const res = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain; charset=utf-8" },
      body: text,
    });
    assert.equal(res.status, 200);
    const saved = JSON.parse(res.body).saved[0];
    assert.equal(saved.size, Buffer.byteLength(text));
    assert.equal(fs.readFileSync(path.join(inbox, saved.name), "utf8"), text);
    const over = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain" },
      body: "t".repeat(5 * 1024 * 1024 + 1),
    });
    assert.equal(over.status, 413);
    assert.match(JSON.parse(over.body).error, /5MB_limit/);
  });
});

// Fixed (was pinned in #1): /api/text stringified whatever JSON value sat
// under "text", so an object was stored as the literal "[object Object]"
// and an array was joined with commas, instead of being refused.
test("non-string JSON text is refused and nothing is stored", async () => {
  await withServer({}, async ({ port, inbox }) => {
    for (const value of [{ a: 1 }, ["a", "b"], true, false, 0, 42]) {
      const res = await request(port, {
        method: "POST",
        pathname: "/api/text",
        headers: { ...auth(), "content-type": "application/json" },
        body: JSON.stringify({ text: value }),
      });
      assert.equal(res.status, 400, JSON.stringify(value));
      assert.deepEqual(JSON.parse(res.body), { error: "text_must_be_string" });
    }
    assert.deepEqual(dataFiles(inbox), []);
    // A string still works, and a missing or null text stays "empty_text".
    const ok = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "application/json" },
      body: JSON.stringify({ text: "plain string" }),
    });
    assert.equal(ok.status, 200);
    assert.equal(fs.readFileSync(path.join(inbox, JSON.parse(ok.body).saved[0].name), "utf8"), "plain string");
  });
});

// Fixed (was pinned in #1): files were written one by one; if a later write
// failed the response was 500 server_error while the files already written
// stayed in the inbox without the client knowing, so a retry duplicated
// them. /api/text had the same shape (its .txt stayed when the .meta write
// failed). Now nothing already saved is deleted, the failing item leaves no
// half-written piece, and the response lists what was saved and what failed.

// Makes the nth data-file write (a write outside .meta) fail with ENOSPC
// after writing a few bytes, the way a full disk does.
async function withFailingDataWrite(nth, fn) {
  const original = fs.writeFileSync;
  let dataWrites = 0;
  fs.writeFileSync = function patched(file, data, options) {
    if (typeof file === "string" && !file.includes(`${path.sep}.meta${path.sep}`)) {
      dataWrites += 1;
      if (dataWrites === nth) {
        original.call(fs, file, Buffer.from(data).subarray(0, 2), options);
        throw Object.assign(new Error(`ENOSPC: no space left on device, write '${file}'`), { code: "ENOSPC" });
      }
    }
    return original.call(fs, file, data, options);
  };
  try {
    return await fn();
  } finally {
    fs.writeFileSync = original;
  }
}

test("a batch with one failed file keeps the saved ones and reports both", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const res = await withFailingDataWrite(2, () => upload(port, [
      { name: "file", filename: "one.txt", data: "1111" },
      { name: "file", filename: "two.txt", data: "2222" },
      { name: "file", filename: "three.txt", data: "3333" },
    ]));
    assert.equal(res.status, 207);
    const body = JSON.parse(res.body);
    assert.equal(body.ok, false);
    assert.equal(body.error, "partial_failure");
    assert.deepEqual(body.saved.map((item) => item.name.replace(/^.*_/, "")), ["one.txt", "three.txt"]);
    assert.deepEqual(body.failed, [{ name: "two.txt", error: "write_failed", code: "ENOSPC" }]);
    // Saved files are whole and keep their metadata; the failed one left no partial file.
    const files = dataFiles(inbox).sort();
    assert.deepEqual(files, body.saved.map((item) => item.name).sort());
    for (const item of body.saved) {
      assert.equal(fs.readFileSync(path.join(inbox, item.name), "utf8").length, 4);
      assert.ok(fs.existsSync(path.join(inbox, ".meta", `${item.name}.json`)));
    }
    assert.equal(fs.readdirSync(path.join(inbox, ".meta")).length, 2);
    assert.equal(res.body.includes(inbox), false, "failure reasons must not carry paths");
  });
});

test("a batch where every file fails is not a 200 and leaves nothing behind", async () => {
  await withServer({}, async ({ port, inbox }) => {
    fs.rmSync(path.join(inbox, ".meta"), { recursive: true, force: true });
    const res = await upload(port, [
      { name: "file", filename: "one.txt", data: "1" },
      { name: "file", filename: "two.txt", data: "2" },
    ]);
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(res.body), {
      ok: false,
      error: "server_error",
      saved: [],
      failed: [
        { name: "one.txt", error: "write_failed", code: "ENOENT" },
        { name: "two.txt", error: "write_failed", code: "ENOENT" },
      ],
    });
    assert.deepEqual(dataFiles(inbox), [], "no data file without its metadata");
  });
});

test("text endpoint reports a failed write the same way and leaves no orphan .txt", async () => {
  await withServer({}, async ({ port, inbox }) => {
    fs.rmSync(path.join(inbox, ".meta"), { recursive: true, force: true });
    const res = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain" },
      body: "hello",
    });
    assert.equal(res.status, 500);
    assert.deepEqual(JSON.parse(res.body), {
      ok: false,
      error: "server_error",
      saved: [],
      failed: [{ name: "text", error: "write_failed", code: "ENOENT" }],
    });
    assert.deepEqual(dataFiles(inbox), []);
  });
  await withServer({}, async ({ port }) => {
    const ok = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain" },
      body: "hello",
    });
    assert.equal(ok.status, 200);
    const body = JSON.parse(ok.body);
    assert.equal(body.ok, true);
    assert.deepEqual(body.failed, []);
    assert.equal(body.saved.length, 1);
  });
});

test("failed writes log the stored file name and error code, never the inbox path", async () => {
  await withServer({}, async ({ port, inbox, logger }) => {
    const res = await withFailingDataWrite(2, () => upload(port, [
      { name: "file", filename: "one.txt", data: "1111" },
      { name: "file", filename: "two.txt", data: "2222" },
    ]));
    assert.equal(res.status, 207);
    const failures = logger.lines.filter((line) => line.includes("write failed"));
    assert.equal(failures.length, 1, logger.lines.join("\n"));
    assert.match(failures[0], /write failed: [0-9TZ-]+_upload_[0-9a-f]{8}_two\.txt ENOSPC$/);
    assert.equal(failures[0].includes(inbox), false);
    assert.equal(failures[0].includes(path.sep + "two.txt"), false);
  });
  await withServer({}, async ({ port, inbox, logger }) => {
    fs.rmSync(path.join(inbox, ".meta"), { recursive: true, force: true });
    const res = await request(port, {
      method: "POST",
      pathname: "/api/text",
      headers: { ...auth(), "content-type": "text/plain" },
      body: "hello",
    });
    assert.equal(res.status, 500);
    const failures = logger.lines.filter((line) => line.includes("write failed"));
    assert.equal(failures.length, 1, logger.lines.join("\n"));
    assert.match(failures[0], /write failed: [0-9TZ-]+_text_[0-9a-f]{8}\.txt ENOENT$/);
    assert.equal(failures[0].includes(inbox), false);
  });
});

// Runs the page's own response handling (ERROR_TEXT .. responseData, cut out
// of the served page) against real server answers, so the wording is checked
// against what the Mac actually reported rather than by string search.
function pageResponseHandling(page) {
  const start = page.indexOf("const ERROR_TEXT = {");
  const end = page.indexOf("async function connect()");
  assert.ok(start > 0 && end > start, "page script layout changed");
  const sandbox = {};
  vm.runInNewContext(`${page.slice(start, end)}\nthis.responseData = responseData;`, sandbox);
  return async (res) => {
    try {
      return { data: await sandbox.responseData({
        ok: res.status >= 200 && res.status < 300,
        status: res.status,
        statusText: "",
        text: async () => res.body,
      }) };
    } catch (err) {
      return { message: err.message };
    }
  };
}

test("the phone page words failures from the response's saved and failed lists", async () => {
  await withServer({}, async ({ port, inbox }) => {
    const page = (await request(port, { pathname: "/" })).body;
    const handle = pageResponseHandling(page);

    // 207: some saved. Not thrown; uploadForm logs saved and failed.
    const partial = await handle(await withFailingDataWrite(2, () => upload(port, [
      { name: "file", filename: "one.txt", data: "1" },
      { name: "file", filename: "two.txt", data: "2" },
      { name: "file", filename: "empty.txt", data: "" },
    ])));
    assert.equal(partial.data.saved.length, 1);
    assert.match(page, /if \(failed\) log\("部分文件没存上：" \+ failed/);
    // uploadForm no longer has a branch for a 2xx with nothing saved.
    assert.equal(page.includes("没有文件存上"), false);

    // 500 with every write failed: says nothing was saved and names each file.
    fs.rmSync(path.join(inbox, ".meta"), { recursive: true, force: true });
    const allFailed = await handle(await upload(port, [
      { name: "file", filename: "a.txt", data: "1" },
      { name: "file", filename: "b.txt", data: "" },
    ]));
    assert.equal(allFailed.message, "一个都没存上；没存上 2 个：a.txt（ENOENT）, b.txt（空文件） (HTTP 500)");

    // A 500 that carries saved items is reported as such, not as "nothing saved".
    const mixed = await handle({ status: 500, body: JSON.stringify({
      ok: false, error: "server_error", saved: [{ name: "x_one.txt" }], failed: [{ name: "two.txt", code: "EIO" }],
    }) });
    assert.equal(mixed.message, "已存上 1 个：x_one.txt；没存上 1 个：two.txt（EIO） (HTTP 500)");

    // A server_error without lists does not claim anything about storage.
    const bare = await handle({ status: 500, body: JSON.stringify({ error: "server_error" }) });
    assert.equal(bare.message, "Mac 上处理出错，没有返回存储结果 (HTTP 500)");
    assert.equal(/什么都没存上/.test(page), false);

    fs.mkdirSync(path.join(inbox, ".meta"));
    const noFiles = await handle(await upload(port, [{ name: "file", filename: "z.txt", data: "" }]));
    assert.equal(noFiles.message, "没有文件被保存（可能选了空文件） (HTTP 400)");
  });
});

// ---------------------------------------------------------------------------
// 4. Methods, paths, leakage and cross-origin exposure
// ---------------------------------------------------------------------------

test("unsupported methods and paths get 404 or 401, never 200 or 500", async () => {
  await withServer({}, async ({ port }) => {
    const cases = [
      ["GET", "/nope", {}, 404],
      ["GET", "/index.html", {}, 404],
      ["GET", "/API/items", {}, 404],
      ["GET", "/%61pi/items", {}, 404],
      ["GET", "/api/../api/items", {}, 401],
      ["GET", "/api/items/../../api/items", auth(), 200],
      ["HEAD", "/", {}, 404],
      ["POST", "/", {}, 404],
      ["PUT", "/", {}, 404],
      ["DELETE", "/api/items", auth(), 404],
      ["PATCH", "/api/text", auth(), 404],
      ["OPTIONS", "/api/upload", {}, 401],
      ["OPTIONS", "/", {}, 404],
      ["POST", "/upload", {}, 404],
      ["GET", "/.meta/", {}, 404],
      ["GET", "/api/items.json", auth(), 404],
    ];
    for (const [method, pathname, headers, expected] of cases) {
      const res = await request(port, { method, pathname, headers });
      assert.equal(res.status, expected, `${method} ${pathname}`);
    }
  });
});

test("responses never carry CORS headers, even for a cross-origin preflight", async () => {
  await withServer({}, async ({ port }) => {
    const origin = "https://attacker.example";
    const probes = [
      { method: "OPTIONS", pathname: "/api/upload", headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "authorization" } },
      { method: "OPTIONS", pathname: "/api/items", headers: { origin, ...auth() } },
      { method: "GET", pathname: "/api/items", headers: { origin, ...auth() } },
      { method: "GET", pathname: "/api/health", headers: { origin } },
      { method: "GET", pathname: "/", headers: { origin } },
      { method: "POST", pathname: "/api/text", headers: { origin, ...auth(), "content-type": "text/plain" }, body: "x" },
    ];
    for (const probe of probes) {
      const res = await request(port, probe);
      const cors = Object.keys(res.headers).filter((name) => name.startsWith("access-control-"));
      assert.deepEqual(cors, [], `${probe.method} ${probe.pathname}`);
    }
  });
});

test("error bodies and access logs never contain the token, inbox path or home directory", async () => {
  await withServer({ maxBody: 1024 }, async ({ port, inbox, logger }) => {
    const bodies = [];
    const collect = (res) => bodies.push(res.body);
    collect(await request(port, { pathname: `/api/items?token=${TEST_TOKEN}` }));
    collect(await request(port, { pathname: "/api/items", headers: auth("wrong") }));
    collect(await request(port, { pathname: `/?token=${TEST_TOKEN}` }));
    collect(await request(port, { method: "POST", pathname: "/api/upload", headers: { ...auth(), "content-type": "text/plain" }, body: "x" }));
    collect(await request(port, { method: "POST", pathname: "/api/upload", headers: auth(), body: "x".repeat(2000) }));
    collect(await request(port, { method: "POST", pathname: "/api/text", headers: auth(), body: "" }));
    collect(await request(port, { pathname: "/api/nope", headers: auth() }));
    // A server_error caused by a filesystem failure (inbox removed).
    fs.rmSync(inbox, { recursive: true, force: true });
    collect(await request(port, { method: "POST", pathname: "/api/text", headers: auth(), body: "x" }));
    const raw = await rawRequest(port, `GET // HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TEST_TOKEN}\r\n\r\n`);
    bodies.push(raw);

    const secrets = [TEST_TOKEN, inbox, os.homedir()].filter((value) => value && value !== "/");
    for (const body of bodies) {
      for (const secret of secrets) {
        assert.equal(body.includes(secret), false, `response leaked ${secret}: ${body.slice(0, 200)}`);
      }
    }
    assert.match(bodies[7], /server_error/);
    for (const line of logger.lines) {
      assert.equal(line.includes(TEST_TOKEN), false, `log leaked the token: ${line}`);
      assert.equal(line.includes(inbox), false, `log leaked the inbox path: ${line}`);
    }
  });
});

test("the app shell sends its hardening headers", async () => {
  await withServer({}, async ({ port }) => {
    const res = await request(port, { pathname: "/" });
    assert.equal(res.headers["x-frame-options"], "DENY");
    assert.equal(res.headers["referrer-policy"], "no-referrer");
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.match(res.headers["content-security-policy"], /connect-src 'self'/);
    assert.match(res.headers["content-security-policy"], /form-action 'self'/);
    const api = await request(port, { pathname: "/api/items", headers: auth() });
    assert.equal(api.headers["cache-control"], "no-store");
    assert.equal(api.headers["x-content-type-options"], "nosniff");
  });
});

// Fixed (was pinned in #1): a request-target that WHATWG URL cannot parse
// ("//", "//host:bad/...", "http://[::1") made `new URL` throw inside the
// handler, which answered 500 server_error and logged a "handler error".
test("unparseable request targets get 400 and are not logged as server errors", async () => {
  await withServer({}, async ({ port, logger }) => {
    for (const target of ["//", "//x:bad/api/items", "http://[::1", `//x:bad/api/items?token=${TEST_TOKEN}`]) {
      const out = await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
      assert.equal(statusOf(out), 400, target);
      assert.match(out, /"error":"bad_request"/);
      assert.doesNotMatch(out, /server_error|at |Error:/);
    }
    const health = await request(port, { pathname: "/api/health" });
    assert.equal(health.status, 200);
    assert.equal(logger.lines.filter((line) => line.includes("handler error")).length, 0);
    const notes = logger.lines.filter((line) => line.includes("unparseable request target"));
    assert.equal(notes.length, 4);
    for (const line of logger.lines) {
      assert.equal(line.includes(TEST_TOKEN), false, line);
      assert.equal(line.includes("\n    at "), false, "no stack trace in the log");
    }
  });
});

// The installer and the service share one rule for ALLOWED_HOSTS entries
// (allowedHostProblem in server.js). The installer is stricter in one point:
// an empty entry is a typo there, while loadConfig drops it.
test("allowedHostsProblem names the entry the installer must refuse", () => {
  for (const good of ["mac.local", "mac.tail1234.ts.net,Mac.local", " Mac.local , 100.64.0.7 ", "fd7a::1", "[fd7a::1]", "mac.local."]) {
    assert.equal(allowedHostsProblem(good), "", good);
  }
  for (const [bad, named] of [
    ["mac.local:8765", /entry 1 \("mac\.local:8765"\).*has a port/],
    ["mac.local,100.64.0.7:8765", /entry 2 \("100\.64\.0\.7:8765"\).*has a port/],
    ["mac.local,[fd7a::1]:8765", /entry 2 .*has a port/],
    ["mac.local,,x.local", /entry 2 of 3 is empty/],
    ["mac.local,", /entry 2 of 2 is empty/],
    [",mac.local", /entry 1 of 2 is empty/],
    [" ", /entry 1 of 1 is empty/],
    ["mac.local, ,x.local", /entry 2 of 3 is empty/],
    ["mac local", /entry 1 \("mac local"\) is not accepted/],
    ["mac.local,a\tb", /entry 2 .* is not accepted/],
    ["*.ts.net", /entry 1 \("\*\.ts\.net"\) is not accepted/],
    ["mac.local,*", /entry 2 \("\*"\) is not accepted/],
    ["http://mac.local", /entry 1 .* is not accepted/],
    ["mac.local/x", /entry 1 .* is not accepted/],
    ["$(id)", /entry 1 .* is not accepted/],
  ]) {
    assert.match(allowedHostsProblem(bad), named, bad);
    // Whatever the installer refuses for its content, the service refuses or
    // ignores too; it never accepts an entry the installer rejected as invalid.
    if (!/is empty/.test(allowedHostsProblem(bad))) {
      assert.throws(() => validateConfig(loadConfig({ ALLOWED_HOSTS: bad, INBOX: "/nonexistent" })), /ALLOWED_HOSTS/, bad);
    }
  }
});

// Runs the real installer, but only with values it must refuse, and checks
// that it stops before writing anything. HOME is a temp directory and a stub
// launchctl is first in PATH, so even a broken check could not load a service
// or touch the real LaunchAgents folder.
test("the installer refuses a bad BRIDGE_ALLOWED_HOSTS before writing anything", (t) => {
  if (process.platform === "win32") return t.skip("bash installer");
  const { spawnSync } = require("node:child_process");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "phone-drop-installer-"));
  const stubDir = path.join(home, "stub-bin");
  fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, "launchctl"), "#!/bin/sh\necho launchctl-must-not-run >&2\nexit 97\n", { mode: 0o755 });
  const script = path.join(__dirname, "..", "scripts", "install-launchd.sh");
  try {
    for (const [value, named] of [
      ["mac.local:8765", /entry 1 \("mac\.local:8765"\).*has a port/],
      ["mac.local,,x.local", /entry 2 of 3 is empty/],
      ["mac.local,a b", /entry 2 \("a b"\) is not accepted/],
      ["*.ts.net", /entry 1 \("\*\.ts\.net"\) is not accepted/],
      ["mac.local,$(touch " + path.join(home, "pwned") + ")", /entry 2 .* is not accepted/],
    ]) {
      const run = spawnSync("bash", [script], {
        encoding: "utf8",
        timeout: 20_000,
        stdio: ["ignore", "pipe", "pipe"],
        env: {
          HOME: home,
          PATH: `${stubDir}:/usr/bin:/bin`,
          BRIDGE_NODE_BIN: process.execPath,
          BRIDGE_TOKEN: TEST_TOKEN,
          BRIDGE_LISTEN_HOSTS: "127.0.0.1",
          BRIDGE_ALLOWED_HOSTS: value,
        },
      });
      assert.equal(run.status, 1, `${value}: ${run.stderr}`);
      assert.match(run.stderr, /^BRIDGE_ALLOWED_HOSTS: /, value);
      assert.match(run.stderr, named, value);
      assert.doesNotMatch(run.stderr, /launchctl-must-not-run/, value);
      assert.ok(!run.stderr.includes(TEST_TOKEN) && !run.stdout.includes(TEST_TOKEN), "token must not be printed");
      // The script's exit trap always creates an empty ~/.Trash; nothing else
      // (no token file, no Library/LaunchAgents, no inbox) may appear.
      assert.deepEqual(fs.readdirSync(home).filter((name) => name !== ".Trash").sort(), ["stub-bin"], `${value}: nothing may be written under HOME`);
      assert.deepEqual(fs.readdirSync(path.join(home, ".Trash")), [], value);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
