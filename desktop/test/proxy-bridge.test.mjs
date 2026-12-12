// 本地代理桥的单测：自己搭假的 HTTP 代理、假的 HTTPS（自签证书）代理、假的 SOCKS5 代理
// 和一个假的目标站，全部只绑 127.0.0.1 随机端口，不碰外网也不碰线上实例。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { once } from "node:events";
import tls from "node:tls";
import { ProxyBridgeError, createProxyBridge, parseProxyUrl, redactProxySecrets } from "../desktopd/proxy-bridge.mjs";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "hob-proxy-bridge-"));
const certPath = path.join(tempDir, "cert.pem");
const keyPath = path.join(tempDir, "key.pem");
// 自签证书给假的 HTTPS 代理用；SAN 带上 127.0.0.1，桥按 IP 连时证书校验能过
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyPath, "-out", certPath, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });
const cert = fs.readFileSync(certPath);
// 另一张给 IPv6 上游用：SAN 里是 IP 地址 ::1（TLS 按 IP SAN 校验，不认 servername）
const cert6Path = path.join(tempDir, "cert6.pem");
const key6Path = path.join(tempDir, "key6.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key6Path, "-out", cert6Path, "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:::1"], { stdio: "ignore" });
const cert6 = fs.readFileSync(cert6Path);

const openServers = [];
after(async () => {
  for (const { server, sockets } of openServers) {
    // 先把还开着的双向连接断掉：不断的话 server.close 会一直等，测试挂在这里
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function listen(server, host = "127.0.0.1") {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, host, () => {
      const { port } = server.address();
      openServers.push({ server, sockets });
      resolve(port);
    });
  });
}

// 读到 \r\n\r\n 为止，剩下的字节是请求体或隧道数据
function readHead(socket) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const match = /\r?\n\r?\n/.exec(buffer.toString("latin1"));
      if (!match) return;
      socket.off("data", onData);
      socket.off("error", onError);
      resolve({ text: buffer.toString("latin1").slice(0, match.index), rest: buffer.subarray(match.index + match[0].length) });
    };
    const onError = (error) => reject(error);
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

function parseHeaders(text) {
  const headers = {};
  for (const line of text.split("\r\n").slice(1)) {
    const at = line.indexOf(":");
    if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
  }
  return headers;
}

// 经桥发一条普通 HTTP 代理请求（绝对形态 request-target）
function proxyRequest(port, url, { method = "GET", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, method, path: url, headers }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end(body);
  });
}

// 经桥建一条 CONNECT 隧道，然后在隧道里发一个 HTTP 请求，拿到隧道里的响应原文
function tunnelRequest(port, target, requestLine = "GET /inside HTTP/1.1\r\nHost: inside.example\r\nConnection: close\r\n\r\n") {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let headDone = false;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(buffer.toString("latin1"));
    };
    const timer = setTimeout(() => finish(new Error("隧道测试超时")), 10_000);
    socket.on("error", finish);
    socket.on("close", () => finish());
    socket.on("end", () => finish());
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (headDone) return;
      const match = /\r?\n\r?\n/.exec(buffer.toString("latin1"));
      if (!match) return;
      headDone = true;
      buffer = buffer.subarray(match.index + match[0].length); // 200 响应头不算隧道数据
      socket.write(requestLine);
    });
    socket.once("connect", () => socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  });
}

/** 假目标站：把请求行、请求体和正文回出来，好让测试看清桥转发了什么。 */
async function startOrigin() {
  const seen = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      seen.push({ method: request.method, url: request.url, headers: request.headers });
      const body = `origin ${request.method} ${request.url} body=${Buffer.concat(chunks).toString("utf8") || "-"}`;
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": Buffer.byteLength(body) });
      response.end(body);
    });
  });
  return { port: await listen(server), seen };
}

/**
 * 假 HTTP/HTTPS 代理：认 Basic 账密（没配账密就不校验），支持绝对形态请求和 CONNECT。
 * 连目标一律连 toPort（假目标站），这样测试不依赖任何真实域名解析。
 * rejectAuthWith 用来模拟上游 407。
 */
function httpProxyHandler({ username = null, password = null, toPort, rejectAuthWith = null } = {}) {
  const log = { requests: [] };
  const expected = username ? `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}` : null;
  const onConnection = (socket) => {
    let buffer = Buffer.alloc(0);
    let peer = null;
    const queued = [];
    let phase = "head";
    const send = (chunk) => {
      if (peer) peer.write(chunk);
      else queued.push(chunk);
    };
    const attachPeer = () => {
      peer.pipe(socket); // 响应方向；请求方向由下面的 data 处理转发，不能两边都写
      peer.on("error", () => socket.destroy());
    };
    const handleHead = (text) => {
      const lines = text.split(/\r?\n/);
      const [requestLine, ...headerLines] = lines;
      const headers = parseHeaders(text);
      log.requests.push({ requestLine, headers });
      if (rejectAuthWith || (expected && headers["proxy-authorization"] !== expected)) {
        socket.write(`HTTP/1.1 ${rejectAuthWith ?? 407} Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n`);
        socket.end();
        return;
      }
      const [method, target] = requestLine.split(/\s+/);
      if (method === "CONNECT") {
        peer = net.connect(toPort, "127.0.0.1");
        attachPeer();
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        return;
      }
      const url = new URL(target);
      peer = net.connect(toPort, "127.0.0.1");
      attachPeer();
      const forwarded = [`${method} ${url.pathname}${url.search} HTTP/1.1`];
      for (const line of headerLines) {
        const name = line.slice(0, line.indexOf(":")).trim().toLowerCase();
        // connection 照原样转给假源站：桥发的是 Connection: close，源站回完就该收尾。
        // 剥掉它的话源站按默认 5s keepAliveTimeout 挂着连接，每条用例白等六秒。
        if (name === "proxy-authorization" || name === "proxy-connection") continue;
        forwarded.push(line);
      }
      peer.write(`${forwarded.join("\r\n")}\r\n\r\n`);
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (phase === "head") {
        const match = /\r?\n\r?\n/.exec(buffer.toString("latin1"));
        if (!match) return;
        const text = buffer.toString("latin1").slice(0, match.index);
        buffer = buffer.subarray(match.index + match[0].length);
        phase = "body";
        handleHead(text);
        if (buffer.length) send(buffer);
        buffer = Buffer.alloc(0);
        return;
      }
      send(buffer);
      buffer = Buffer.alloc(0);
    });
    socket.on("error", () => socket.destroy());
  };
  onConnection.log = log;
  return onConnection;
}

async function startHttpProxy(config) {
  const handler = httpProxyHandler(config);
  return { port: await listen(net.createServer(handler)), log: handler.log };
}

// 假 HTTPS 代理：同一套逻辑套在 TLS 上，桥那边用 options.tls 传自签 CA
async function startHttpsProxy(config) {
  const handler = httpProxyHandler(config);
  const server = tls.createServer({ cert, key: fs.readFileSync(keyPath) }, handler);
  return { port: await listen(server), log: handler.log };
}

/** 从 socket 上按字节顺序读：共用一个缓冲，握手分包也不会丢字节。 */
function byteReader(socket) {
  let buffer = Buffer.alloc(0);
  const onData = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
  };
  socket.on("data", onData);
  return {
    read(size) {
      return new Promise((resolve, reject) => {
        const take = () => {
          if (buffer.length >= size) {
            const out = buffer.subarray(0, size);
            buffer = buffer.subarray(size);
            resolve(out);
            return true;
          }
          return false;
        };
        if (take()) return;
        const onData = () => {
          if (take()) cleanup();
        };
        const onError = (error) => {
          cleanup();
          reject(error);
        };
        const onClose = () => {
          cleanup();
          reject(new Error("连接被关闭"));
        };
        const cleanup = () => {
          socket.off("data", onData);
          socket.off("error", onError);
          socket.off("close", onClose);
        };
        socket.on("data", onData);
        socket.on("error", onError);
        socket.on("close", onClose);
      });
    },
  };
}

/**
 * 假 SOCKS5 代理：RFC 1928 握手 + 可选 RFC 1929 账密认证，把收到的 ATYP 和地址记下来，
 * 连目标一律连 toPort（模拟「上游自己做域名解析」）。
 * 桥如果对域名走本地 DNS，这个假代理连不上，测试就会失败。
 */
async function startSocks5Proxy({ username = null, password = null, toPort } = {}) {
  const log = { greetings: [], auth: null, requests: [] };
  const onConnection = async (socket) => {
    try {
      const reader = byteReader(socket);
      const version = (await reader.read(1))[0];
      const count = (await reader.read(1))[0];
      const methods = [...(await reader.read(count))];
      log.greetings.push({ version, methods });
      const chosen = username ? (methods.includes(0x02) ? 0x02 : 0xff) : methods.includes(0x00) ? 0x00 : 0xff;
      socket.write(Buffer.from([0x05, chosen]));
      if (chosen === 0xff) {
        socket.end();
        return;
      }
      if (chosen === 0x02) {
        await reader.read(1); // RFC 1929 第一个字节是版本 0x01
        const userLength = (await reader.read(1))[0];
        const user = (await reader.read(userLength)).toString("utf8");
        const passLength = (await reader.read(1))[0];
        const pass = (await reader.read(passLength)).toString("utf8");
        const ok = user === username && pass === password;
        log.auth = { user, pass, accepted: ok };
        socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) {
          socket.end();
          return;
        }
      }
      const head = await reader.read(4);
      const atyp = head[3];
      let host = "";
      let addressBytes = Buffer.alloc(0);
      if (atyp === 0x01) {
        addressBytes = await reader.read(4);
        host = [...addressBytes].join(".");
      } else if (atyp === 0x04) {
        addressBytes = await reader.read(16);
      } else if (atyp === 0x03) {
        const length = (await reader.read(1))[0];
        addressBytes = await reader.read(length);
        host = addressBytes.toString("utf8");
      } else {
        socket.end();
        return;
      }
      const portBytes = await reader.read(2);
      log.requests.push({ version: head[0], command: head[1], atyp, host, addressBytes, port: (portBytes[0] << 8) | portBytes[1] });
      socket.write(Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1]), Buffer.from([portBytes[0], portBytes[1]])]));
      const peer = net.connect(toPort, "127.0.0.1");
      peer.pipe(socket);
      socket.pipe(peer);
      socket.on("error", () => peer.destroy());
      peer.on("error", () => socket.destroy());
    } catch {
      socket.destroy();
    }
  };
  return { port: await listen(net.createServer(onConnection)), log };
}

const USER = "exit-user";
const PASSWORD = "exit-pass-42";
const BASIC = Buffer.from(`${USER}:${PASSWORD}`, "utf8").toString("base64");

test("parseProxyUrl 收 http/https/socks5/socks5h，socks5h 归一成 socks5", () => {
  assert.deepEqual(parseProxyUrl("http://exit.example.net:8888").info, { protocol: "http", host: "exit.example.net", port: 8888, hasAuth: false });
  assert.equal(parseProxyUrl("https://exit.example.net").port, 443, "没写端口按协议默认");
  assert.equal(parseProxyUrl("socks5://exit.example.net:1080").protocol, "socks5");
  assert.equal(parseProxyUrl("socks5h://exit.example.net:1080").protocol, "socks5", "socks5h 归一成 socks5");
  assert.equal(parseProxyUrl("socks5h://exit.example.net").port, 1080);
  assert.equal(parseProxyUrl("http://[::1]:8080").host, "::1", "IPv6 字面量去掉方括号");
});

test("parseProxyUrl 解码用户名密码里的 percent-encoding", () => {
  const parsed = parseProxyUrl(`socks5://us%40er:p%40ss-w%2Frd@exit.example.net:1080`);
  assert.equal(parsed.username, "us@er");
  assert.equal(parsed.password, "p@ss-w/rd");
  assert.equal(parsed.hasAuth, true);
  assert.deepEqual(parsed.info, { protocol: "socks5", host: "exit.example.net", port: 1080, hasAuth: true });
  assert.equal(parsed.info.username, undefined, "脱敏展示结构里不带凭据");
  assert.equal(parsed.info.password, undefined);
  assert.equal(parsed.upstream, "socks5://exit.example.net:1080", "不含凭据，可以打日志");
});

test("parseProxyUrl 拒绝不合法协议、端口和多余部分", () => {
  for (const bad of [
    "",
    "ftp://exit.example.net:21",
    "socks4://exit.example.net:1080",
    "http://exit.example.net:0",
    "http://exit.example.net:70000",
    "http://exit.example.net:-1",
    "http://exit.example.net/a/b",
    "http://exit.example.net?q=1",
    "http://exit.example.net#frag",
    "http://exa mple.net:1080",
    "socks5://exit.example.net:1080,",
    "socks5://exit.example.net:1080;",
    "http://exit.exam\nple.net:1080",
    "not-a-url",
  ]) {
    assert.throws(() => parseProxyUrl(bad), ProxyBridgeError, bad);
  }
  assert.throws(() => parseProxyUrl("ftp://exit.example.net:21"), /协议只支持 http、https、socks5、socks5h/);
});

test("redactProxySecrets 擦掉含密 URL、用户名、密码和 Basic base64", () => {
  const parsed = parseProxyUrl(`socks5://${USER}:${PASSWORD}@exit.example.net:1080`);
  const text = [
    `连不上 socks5://${USER}:${PASSWORD}@exit.example.net:1080`,
    `用户名 ${USER} 认证失败`,
    `密码 ${PASSWORD} 不对`,
    `Proxy-Authorization: Basic ${BASIC}`,
    `编码后的密码 ${encodeURIComponent(PASSWORD)}`,
  ].join("\n");
  const redacted = redactProxySecrets(text, parsed);
  for (const secret of [USER, PASSWORD, BASIC, encodeURIComponent(PASSWORD)]) {
    assert.ok(!redacted.includes(secret), `还留着 ${secret}`);
  }
  assert.ok(redacted.includes("[已隐藏]"));
  assert.ok(redacted.includes("exit.example.net:1080"), "host:port 留着方便排查");
});

test("redactProxySecrets 认得 percent-encoding 形式", () => {
  const parsed = parseProxyUrl("socks5://exit-user:p%40ss-w%2Frd@exit.example.net:1080");
  const redacted = redactProxySecrets("凭据 p%40ss-w%2Frd 和 p@ss-w/rd 都错了", parsed);
  assert.ok(!redacted.includes("p%40ss-w%2Frd"));
  assert.ok(!redacted.includes("p@ss-w/rd"));
});

/** 直接往桥上写原始字节，用来测 chunked、没有 Host 头这类手工构造的请求。 */
function rawProxyRequest(port, raw) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(buffer.toString("latin1"));
    };
    // 到点就用已经收到的字节收尾：上游 keep-alive 时 socket 不会自己关，不能挂死测试
    const timer = setTimeout(finish, 5_000);
    socket.on("error", finish);
    socket.on("end", () => finish());
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const text = buffer.toString("latin1");
      const match = /\r?\n\r?\n/.exec(text);
      if (!match) return;
      const length = /(content-length:\s*\d+)/i.exec(text.slice(0, match.index))?.[1];
      const claimed = length ? Number(length.split(":")[1].trim()) : -1;
      if (claimed >= 0 && buffer.length >= match.index + match[0].length + claimed) finish();
    });
    socket.once("connect", () => socket.write(raw));
  });
}

test("上游 http 代理无账密：普通 HTTP 请求透传", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/hello");
    assert.equal(response.status, 200);
    assert.match(response.body, /^origin GET \/hello/);
    assert.equal(origin.seen[0].url, "/hello", "上游代理拿到的是路径形态");
    assert.equal(origin.seen[0].headers["proxy-authorization"], undefined);
    assert.equal(proxy.log.requests[0].headers["proxy-authorization"], undefined, "本地桥这一侧无认证，不注入凭据");
    assert.match(response.headers.connection ?? "", /close/i, "回给浏览器的响应要说明连接要关，免得它复用");
  } finally {
    await bridge.close();
  }
});

test("上游 http 代理带账密：注入上游凭据并覆盖入站的假凭据", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ username: USER, password: PASSWORD, toPort: origin.port });
  const bridge = await createProxyBridge(`http://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`);
  try {
    const inbound = `Basic ${Buffer.from("someone:elsesecret", "utf8").toString("base64")}`;
    const response = await proxyRequest(bridge.port, "http://origin.example.test/hello", { headers: { "Proxy-Authorization": inbound } });
    assert.equal(response.status, 200);
    assert.equal(proxy.log.requests[0].headers["proxy-authorization"], `Basic ${BASIC}`, "入站凭据被换成上游的真凭据");
    assert.equal(origin.seen[0].headers["proxy-authorization"], undefined, "凭据只给上游代理，不转给目标站");
  } finally {
    await bridge.close();
  }
});

test("上游 http 代理带账密：CONNECT 隧道", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ username: USER, password: PASSWORD, toPort: origin.port });
  const bridge = await createProxyBridge(`http://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`);
  const tunnel = await tunnelRequest(bridge.port, `origin.example.test:${origin.port}`);
  assert.match(tunnel, /HTTP\/1\.1 200 OK/);
  assert.match(tunnel, /origin GET \/inside/);
  assert.equal(proxy.log.requests[0].requestLine, `CONNECT origin.example.test:${origin.port} HTTP/1.1`);
  assert.equal(proxy.log.requests[0].headers["proxy-authorization"], `Basic ${BASIC}`);
  await bridge.close();
});

test("上游 http 代理无账密：CONNECT 隧道也能用", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const tunnel = await tunnelRequest(bridge.port, `origin.example.test:${origin.port}`);
    assert.match(tunnel, /HTTP\/1\.1 200 OK/);
    assert.match(tunnel, /origin GET \/inside/);
  } finally {
    await bridge.close();
  }
});

test("请求体按 Content-Length 透传，chunked 也能透传", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const posted = await proxyRequest(bridge.port, "http://origin.example.test/upload", { method: "POST", body: "hello-body" });
    assert.match(posted.body, /body=hello-body/);
    const chunked = await rawProxyRequest(
      bridge.port,
      "POST http://origin.example.test/chunked HTTP/1.1\r\nHost: origin.example.test\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"
    );
    assert.match(chunked, /HTTP\/1\.1 200 OK/);
    assert.match(chunked, /body=hello world/, "chunked 的两个块拼起来要完整送到目标");
  } finally {
    await bridge.close();
  }
});

test("上游 https 代理（自签证书）带账密：普通 HTTP 与 CONNECT 都通", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpsProxy({ username: USER, password: PASSWORD, toPort: origin.port });
  const bridge = await createProxyBridge(`https://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`, { tls: { ca: cert } });
  try {
    assert.match(bridge.localUrl, /^http:\/\/127\.0\.0\.1:\d+$/, "桥只听回环地址");
    assert.equal(bridge.info.hasAuth, true);
    assert.equal(JSON.stringify(bridge.info).includes(PASSWORD), false, "展示结构里不带密码");
    const response = await proxyRequest(bridge.port, "http://origin.example.test/secure");
    assert.equal(response.status, 200);
    assert.match(response.body, /origin GET \/secure/);
    assert.equal(proxy.log.requests[0].headers["proxy-authorization"], `Basic ${BASIC}`);
    const tunnel = await tunnelRequest(bridge.port, `origin.example.test:${origin.port}`);
    assert.match(tunnel, /origin GET \/inside/);
    assert.equal(proxy.log.requests[1].requestLine, `CONNECT origin.example.test:${origin.port} HTTP/1.1`);
  } finally {
    await bridge.close();
  }
});

test("上游 https 代理证书不被信任时拒绝连，报错里没有凭据", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpsProxy({ username: USER, password: PASSWORD, toPort: origin.port });
  const errors = [];
  const bridge = await createProxyBridge(`https://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`, {
    timeoutMs: 5_000,
    onError: (error) => errors.push(error),
  });
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/secure");
    assert.equal(response.status, 502, "证书校验没过就不该把流量放出去");
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "upstream_connect_failed");
    for (const secret of [USER, PASSWORD, BASIC]) assert.ok(!errors[0].message.includes(secret), `报错里还留着 ${secret}`);
    assert.ok(errors[0].message.includes(`127.0.0.1:${proxy.port}`), "报错留着上游地址方便排查");
    assert.equal(origin.seen.length, 0, "一条流量都没到目标站");
  } finally {
    await bridge.close();
  }
});

test("上游 socks5 无账密：域名走 ATYP=0x03，由上游解析，不在本地查 DNS", async () => {
  const origin = await startOrigin();
  const proxy = await startSocks5Proxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`socks5://127.0.0.1:${proxy.port}`);
  try {
    const response = await proxyRequest(bridge.port, "http://remote-only.invalid:8080/hello");
    assert.equal(response.status, 200, "remote-only.invalid 解析不出来，说明域名是上游查的");
    assert.match(response.body, /origin GET \/hello/);
    const request = proxy.log.requests[0];
    assert.equal(request.atyp, 0x03, "域名必须走 ATYP=0x03");
    assert.equal(request.host, "remote-only.invalid");
    assert.equal(request.port, 8080);
    assert.equal(request.command, 0x01);
    assert.deepEqual(proxy.log.greetings[0].methods, [0x00], "没给凭据就不提用户名密码认证");
    assert.equal(proxy.log.auth, null, "没走 RFC 1929");
    assert.equal(origin.seen[0].url, "/hello", "request-target 写成路径形态");
  } finally {
    await bridge.close();
  }
});

test("上游 socks5 带账密：走 RFC 1929 认证，普通 HTTP 与 CONNECT 都通", async () => {
  const origin = await startOrigin();
  const proxy = await startSocks5Proxy({ username: USER, password: PASSWORD, toPort: origin.port });
  const bridge = await createProxyBridge(`socks5://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`);
  try {
    const response = await proxyRequest(bridge.port, "http://remote-only.invalid:8080/hello");
    assert.equal(response.status, 200);
    assert.deepEqual(proxy.log.greetings[0].methods, [0x02, 0x00], "有凭据就优先提 RFC 1929");
    assert.deepEqual(proxy.log.auth, { user: USER, pass: PASSWORD, accepted: true });
    assert.equal(proxy.log.requests[0].atyp, 0x03);
    const tunnel = await tunnelRequest(bridge.port, "remote-only.invalid:8080");
    assert.match(tunnel, /origin GET \/inside/);
    assert.equal(proxy.log.requests[1].command, 0x01, "CONNECT 走命令码 0x01");
    assert.equal(proxy.log.requests[1].atyp, 0x03);
  } finally {
    await bridge.close();
  }
});

test("上游 socks5：IP 字面量走 ATYP=0x01 / 0x04，没有 Host 头时按目标补上", async () => {
  const origin = await startOrigin();
  const proxy = await startSocks5Proxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`socks5://127.0.0.1:${proxy.port}`);
  try {
    const ipv4 = await rawProxyRequest(bridge.port, "GET http://203.0.113.7/hello HTTP/1.1\r\n\r\n");
    assert.match(ipv4, /HTTP\/1\.1 200 OK/);
    assert.equal(proxy.log.requests[0].atyp, 0x01);
    assert.deepEqual([...proxy.log.requests[0].addressBytes], [203, 0, 113, 7]);
    assert.equal(origin.seen[0].headers.host, "203.0.113.7", "客户端没给 Host，桥按目标补");

    const ipv6 = await rawProxyRequest(bridge.port, "GET http://[2001:db8::1]:443/hello HTTP/1.1\r\nHost: [2001:db8::1]:443\r\n\r\n");
    assert.match(ipv6, /HTTP\/1\.1 200 OK/);
    assert.equal(proxy.log.requests[1].atyp, 0x04);
    assert.equal(proxy.log.requests[1].addressBytes.length, 16);
    assert.deepEqual([...proxy.log.requests[1].addressBytes].slice(0, 4), [0x20, 0x01, 0x0d, 0xb8]);
  } finally {
    await bridge.close();
  }
});

test("上游回 407：桥报凭据被拒，报错和日志里没有凭据", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ username: USER, password: "别人手里的密码", toPort: origin.port });
  const errors = [];
  const bridge = await createProxyBridge(`http://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`, {
    onError: (error) => errors.push(error),
  });
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/hello");
    assert.equal(response.status, 502);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "upstream_auth_failed");
    for (const secret of [USER, PASSWORD, BASIC]) {
      assert.ok(!errors[0].message.includes(secret), `报错里还留着 ${secret}`);
      assert.ok(!JSON.stringify(errors[0]).includes(secret), `错误对象里还留着 ${secret}`);
      assert.ok(!String(errors[0].stack).includes(secret), `堆栈里还留着 ${secret}`);
    }
    assert.ok(errors[0].message.includes(`127.0.0.1:${proxy.port}`), "报错留着上游地址方便排查");
    assert.equal(origin.seen.length, 0, "凭据被拒时不该把流量放出去");
  } finally {
    await bridge.close();
  }
});

test("上游 socks5 拒绝凭据：报错里没有凭据", async () => {
  const origin = await startOrigin();
  const proxy = await startSocks5Proxy({ username: USER, password: "对不上的密码", toPort: origin.port });
  const errors = [];
  const bridge = await createProxyBridge(`socks5://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`, {
    onError: (error) => errors.push(error),
  });
  try {
    const response = await proxyRequest(bridge.port, "http://remote-only.invalid:8080/hello");
    assert.equal(response.status, 502);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "upstream_auth_failed");
    for (const secret of [USER, PASSWORD, BASIC]) assert.ok(!errors[0].message.includes(secret), `报错里还留着 ${secret}`);
    assert.equal(proxy.log.auth.accepted, false, "假代理确实拒了");
    assert.equal(origin.seen.length, 0);
  } finally {
    await bridge.close();
  }
});

test("连不上上游：报 ECONNREFUSED，报错里没有凭据", async () => {
  const probe = net.createServer();
  await listen(probe);
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const errors = [];
  const bridge = await createProxyBridge(`socks5://${USER}:${PASSWORD}@127.0.0.1:${deadPort}`, {
    timeoutMs: 3_000,
    onError: (error) => errors.push(error),
  });
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/hello");
    assert.equal(response.status, 502);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, "upstream_connect_failed");
    assert.match(errors[0].message, /连不上上游代理/);
    for (const secret of [USER, PASSWORD, BASIC]) assert.ok(!errors[0].message.includes(secret), `报错里还留着 ${secret}`);
  } finally {
    await bridge.close();
  }
});

test("上游地址不合法时直接拒，不占端口", async () => {
  await assert.rejects(createProxyBridge("ftp://127.0.0.1:21"), ProxyBridgeError);
  await assert.rejects(createProxyBridge("http://127.0.0.1:0"), ProxyBridgeError);
  await assert.rejects(createProxyBridge("socks5://127.0.0.1:1080/extra"), ProxyBridgeError);
  await assert.rejects(createProxyBridge("http://127.0.0.1:80?token=1"), ProxyBridgeError);
  // 空密码是合法的写法，照收
  assert.equal(parseProxyUrl("socks5://user:@127.0.0.1:1080").hasAuth, true);
});

test("close() 停掉监听、断掉在跑的隧道、端口不再有人听", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  const socket = net.connect(bridge.port, "127.0.0.1");
  await once(socket, "connect");
  socket.write(`CONNECT origin.example.test:${origin.port} HTTP/1.1\r\nHost: origin.example.test:${origin.port}\r\n\r\n`);
  const established = new Promise((resolve) => socket.once("data", resolve));
  assert.match((await established).toString("latin1"), /200 Connection Established/);

  const closed = once(socket, "close");
  await bridge.close();
  await closed;
  assert.ok(socket.destroyed, "在跑的隧道被 close() 断掉了");
  await assert.doesNotReject(bridge.close(), "重复 close 不报错");
  await assert.rejects(
    new Promise((resolve, reject) => {
      const next = net.connect(bridge.port, "127.0.0.1");
      next.once("connect", () => {
        next.destroy();
        resolve();
      });
      next.once("error", reject);
    }),
    /ECONNREFUSED|EADDRNOTAVAIL|EPERM|EADDRINUSE/,
    "端口不再有人监听",
  );
});

// ---------------------------------------------------------------------------
// 独立复核提出的回归：请求体分包、SOCKS5 域名格式应答、IPv6、脱敏前缀重叠、
// 客户端早断、上游超时和异常应答。全部还在 127.0.0.1/::1 上用假上游跑。
// ---------------------------------------------------------------------------

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 经桥发绝对形态请求：请求头先发出去，请求体按 chunks 分成几包、每包之间隔一会儿再发，
 * 模拟慢客户端和 TCP 分片（真实浏览器常常就是这么发的）。chunked 时 chunks 是原始帧字节。
 */
function proxyRequestInParts(port, url, { method = "POST", chunks = [], chunked = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let headText = "";
    let headDone = false;
    let settled = false;
    const timer = setTimeout(() => finish(new Error("分片请求测试超时")), 10_000);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) return reject(error);
      resolve({ status: Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(headText)?.[1] ?? 0), body: buffer.toString("utf8") });
    };
    socket.on("error", finish);
    socket.on("close", () => finish());
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (headDone) return;
      const match = /\r?\n\r?\n/.exec(buffer.toString("latin1"));
      if (!match) return;
      headDone = true;
      headText = buffer.toString("latin1").slice(0, match.index);
      buffer = buffer.subarray(match.index + match[0].length);
    });
    socket.once("connect", async () => {
      const length = chunks.reduce((sum, chunk) => sum + Buffer.byteLength(chunk), 0);
      const framing = chunked ? "Transfer-Encoding: chunked\r\n" : `Content-Length: ${length}\r\n`;
      socket.write(`${method} ${url} HTTP/1.1\r\nHost: origin.example.test\r\n${framing}\r\n`);
      await delay(30); // 请求体一定落在头之后的包里
      for (const chunk of chunks) {
        socket.write(chunk);
        await delay(15);
      }
    });
  });
}

/** 假 SOCKS5 代理：握手照 RFC 1928 走，CONNECT 应答的绑定地址字节由调用方给定。 */
async function startSocks5ReplyProxy({ replyAddress, toPort, delayMs = 0 } = {}) {
  const log = { requests: [], replies: 0, bytesAfterReply: 0, closed: 0 };
  const onConnection = async (socket) => {
    socket.on("close", () => {
      log.closed++;
    });
    try {
      const reader = byteReader(socket);
      await reader.read(1); // 版本号
      const count = (await reader.read(1))[0];
      await reader.read(count);
      socket.write(Buffer.from([0x05, 0x00]));
      const head = await reader.read(4);
      const atyp = head[3];
      if (atyp === 0x01) await reader.read(4);
      else if (atyp === 0x04) await reader.read(16);
      else {
        const length = (await reader.read(1))[0];
        await reader.read(length);
      }
      await reader.read(2); // 目标端口
      log.requests.push({ atyp });
      if (delayMs) await delay(delayMs);
      socket.write(replyAddress);
      log.replies++;
      const peer = net.connect(toPort, "127.0.0.1");
      peer.pipe(socket);
      socket.on("data", (chunk) => {
        log.bytesAfterReply += chunk.length; // 桥在握手之后还往上游写了多少字节
      });
      socket.pipe(peer);
      socket.on("error", () => peer.destroy());
      peer.on("error", () => socket.destroy());
    } catch {
      socket.destroy();
    }
  };
  return { port: await listen(net.createServer(onConnection)), log };
}

const IPV4_REPLY = Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1]), Buffer.from([0x0b, 0xb8])]);
const DOMAIN_REPLY = Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x03, 9]), Buffer.from("localhost"), Buffer.from([0x0b, 0xb8])]);
const IPV6_REPLY = Buffer.concat([Buffer.from([0x05, 0x00, 0x00, 0x04]), Buffer.alloc(16), Buffer.from([0x0b, 0xb8])]);

test("请求体和请求头分开发送：Content-Length 分包不丢最后一块", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const cases = [["0123456789"], ["01234", "56789"], ["0", "12345", "6789"], ["01234567", "89"], ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"]];
    for (const chunks of cases) {
      const response = await proxyRequestInParts(bridge.port, "http://origin.example.test/echo", { chunks });
      assert.equal(response.status, 200, `分包 ${chunks.length} 段应该 200`);
      assert.equal(response.body, "origin POST /echo body=0123456789", `分包 ${chunks.join("|")} 的正文不对`);
    }
    assert.equal(origin.seen.length, cases.length);
    for (const entry of origin.seen) assert.equal(entry.headers["content-length"], "10");
  } finally {
    await bridge.close();
  }
});

test("chunked 请求体分片发送：块头和块体跨包也不错位", async () => {
  const origin = await startOrigin();
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const cases = [
      ["5\r\nhello\r\n0\r\n\r\n"], // 对照：整帧一包
      ["5\r\nhe", "llo\r\n0\r\n\r\n"], // 块体跨包
      ["5\r\nh", "e", "llo\r\n", "0\r\n\r\n"], // 块头也跨包
      ["5\r\nhello\r\n0\r\n", "\r\n"], // 终止块跨包
      ["5\r\nhello\r\n", "0\r\n\r\n"],
    ];
    for (const chunks of cases) {
      const response = await proxyRequestInParts(bridge.port, "http://origin.example.test/chunked", { chunks, chunked: true });
      assert.equal(response.status, 200, `分包 ${chunks.length} 段应该 200`);
      assert.equal(response.body, "origin POST /chunked body=hello", `分包 ${chunks.join("|")} 的正文不对`);
    }
    assert.equal(origin.seen.length, cases.length);
  } finally {
    await bridge.close();
  }
});

test("上游 socks5 应答的绑定地址是域名或 IPv6：不多读字节，隧道照常建起来", async () => {
  const origin = await startOrigin();
  for (const replyAddress of [IPV4_REPLY, DOMAIN_REPLY, IPV6_REPLY]) {
    const proxy = await startSocks5ReplyProxy({ replyAddress, toPort: origin.port });
    const bridge = await createProxyBridge(`socks5://127.0.0.1:${proxy.port}`, { timeoutMs: 2_000 });
    try {
      const response = await proxyRequest(bridge.port, "http://origin.example.test/hello");
      assert.equal(response.status, 200, `绑定地址 ATYP=0x${replyAddress[3].toString(16)} 应该 200`);
      assert.equal(response.body, "origin GET /hello body=-");
      assert.equal(proxy.log.requests.length, 1);
    } finally {
      await bridge.close();
    }
  }
});

// 进程里记下来的弃用警告：IPv6 字面量被当成 TLS servername 时 Node 会报 DEP0123
const deprecationWarnings = [];
process.on("warning", (warning) => deprecationWarnings.push(warning));

test("上游是 IPv6 字面量的 https 代理：不把 IP 当 servername，隧道照常建起来", async () => {
  const origin = await startOrigin();
  const handler = httpProxyHandler({ toPort: origin.port });
  const server = tls.createServer({ cert: cert6, key: fs.readFileSync(key6Path) }, handler);
  const proxyPort = await listen(server, "::1");
  const before = deprecationWarnings.length;
  // 证书校验开着：IPv6 字面量走证书里的 IP SAN，桥自己按 16 字节比（Node 自带的比对
  // 在 IPv6 上对不上）。这条用例验的是「IP 字面量不当 servername」和「IPv6 上游整条链路
  // 在严格校验下能走通」。
  const bridge = await createProxyBridge(`https://[::1]:${proxyPort}`, { tls: { ca: cert6 } });
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/hello");
    assert.equal(response.status, 200);
    assert.equal(response.body, "origin GET /hello body=-");
    const ipv6ServerNameWarnings = deprecationWarnings
      .slice(before)
      .filter((warning) => /TLS ServerName/i.test(warning.message));
    assert.deepEqual(ipv6ServerNameWarnings, [], "IPv6 字面量被当成 TLS servername 了（DEP0123）");
  } finally {
    await bridge.close();
  }
});

test("CONNECT 目标是 IPv6：转发给上游时保留方括号", async () => {
  const seen = [];
  const server = net.createServer((socket) => {
    socket.on("data", (chunk) => {
      seen.push(chunk.toString("latin1"));
      socket.write("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      socket.end();
    });
    socket.on("error", () => socket.destroy());
  });
  const port = await listen(server);
  const bridge = await createProxyBridge(`http://127.0.0.1:${port}`);
  try {
    // 上游没建隧道，桥该回 502；这里连响应头一起收下来看
    const text = await new Promise((resolve, reject) => {
      const socket = net.connect(bridge.port, "127.0.0.1");
      let buffer = Buffer.alloc(0);
      const timer = setTimeout(() => {
        socket.destroy();
        resolve(buffer.toString("latin1"));
      }, 5_000);
      socket.on("error", () => {});
      socket.on("close", () => {
        clearTimeout(timer);
        resolve(buffer.toString("latin1"));
      });
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
      });
      socket.once("connect", () => socket.write("CONNECT [2001:db8::1]:443 HTTP/1.1\r\nHost: [2001:db8::1]:443\r\n\r\n"));
    });
    assert.match(text, /502/, "上游没建隧道时桥该回 502");
    const requestLine = seen.join("").split("\r\n")[0];
    assert.equal(requestLine, "CONNECT [2001:db8::1]:443 HTTP/1.1", "IPv6 目标要带方括号，否则上游分不清地址和端口");
  } finally {
    await bridge.close();
  }
});

test("脱敏：用户名是密码的前缀时不留密码尾巴", () => {
  const parsed = { protocol: "socks5", host: "exit.example.net", port: 1080, username: "user", password: "user12345" };
  const redacted = redactProxySecrets("auth failed for user12345 and 127.0.0.1", parsed);
  assert.equal(redacted, "auth failed for [已隐藏] and 127.0.0.1");
  assert.ok(!redacted.includes("12345"), "密码的尾巴留在日志里了");
});

test("脱敏：很短的字面只在独立出现时才擦，不把 IP 和单词切碎", () => {
  const parsed = { protocol: "socks5", host: "exit.example.net", port: 1080, username: "12", password: "a" };
  const redacted = redactProxySecrets("127.0.0.1 failed with a and 12", parsed);
  assert.equal(redacted, "127.0.0.1 failed with [已隐藏] and [已隐藏]");
  // 独立出现的短凭据照样擦得掉
  assert.equal(redactProxySecrets("user:12 pass:a host", { protocol: "socks5", host: "h", port: 1, username: "12", password: "a" }), "user:[已隐藏] pass:[已隐藏] host");
});

// 客户端写完请求就把写端收了（半关闭）时，桥从这条连接上看不出它还要不要读响应，
// 只能按「还要读」处理：把请求发完、把响应送完，再把两边连接收干净。
test("客户端写完请求就半关闭、上游握手又慢：响应照样送完，两边连接都收掉", async () => {
  const origin = await startOrigin();
  const proxy = await startSocks5ReplyProxy({ replyAddress: IPV4_REPLY, toPort: origin.port, delayMs: 250 });
  const bridge = await createProxyBridge(`socks5://127.0.0.1:${proxy.port}`, { timeoutMs: 2_000 });
  try {
    const socket = net.connect(bridge.port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    const settled = new Promise((resolve) => {
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
      });
      socket.on("end", resolve);
      socket.on("close", resolve);
      socket.on("error", resolve);
    });
    socket.on("connect", () => {
      socket.write("GET http://origin.example.test/hello HTTP/1.1\r\nHost: origin.example.test\r\nConnection: close\r\n\r\n");
      socket.end(); // 半关闭：不再发，但读端还在
    });
    await Promise.race([settled, delay(3_000)]);
    const text = buffer.toString("latin1");
    assert.match(text, /^HTTP\/1\.[01] 200/, "半关闭之后响应照样送回来");
    assert.match(text, /origin GET \/hello/, "正文完整");
    // 上游那头的 FIN 要一会儿才走到代理这边，轮询等它，不等固定时长
    for (let i = 0; i < 50 && proxy.log.closed === 0; i++) await delay(20);
    assert.ok(proxy.log.closed >= 1, "上游那条连接收掉了，没挂着等超时");
  } finally {
    await bridge.close();
  }
});

test("上游迟迟不应答：到 timeoutMs 就回 502，报错里没有凭据", async () => {
  const proxy = await startSocks5ReplyProxy({ replyAddress: Buffer.alloc(0), toPort: 1, delayMs: 5_000 }); // 永远不回
  const errors = [];
  const bridge = await createProxyBridge(`socks5://${USER}:${PASSWORD}@127.0.0.1:${proxy.port}`, {
    timeoutMs: 300,
    onError: (error) => errors.push(error),
  });
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/hello");
    assert.equal(response.status, 502);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /超时/);
    for (const secret of [USER, PASSWORD, BASIC]) {
      assert.ok(!errors[0].message.includes(secret), `报错里还留着 ${secret}`);
    }
  } finally {
    await bridge.close();
  }
});

test("上游回的不是 HTTP：报 bad response 并回 502，不挂死", async () => {
  const server = net.createServer((socket) => {
    socket.on("data", () => {
      socket.write("gibberish not http at all\r\n\r\n");
      socket.end();
    });
    socket.on("error", () => socket.destroy());
  });
  const port = await listen(server);
  const errors = [];
  const bridge = await createProxyBridge(`http://127.0.0.1:${port}`, { onError: (error) => errors.push(error) });
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/hello");
    assert.equal(response.status, 502);
    assert.equal(errors[0].code, "upstream_bad_response");
  } finally {
    await bridge.close();
  }
});

test("代理地址末尾空着的 ? 和 # 也拒掉", () => {
  for (const bad of ["socks5://exit.example.net:1080?", "http://exit.example.net:3128?", "http://exit.example.net:3128#", "socks5://exit.example.net:1080?x=1"]) {
    assert.throws(() => parseProxyUrl(bad), (error) => {
      assert.equal(error.code, "invalid_proxy_url");
      assert.match(error.message, /代理地址不合法/);
      return true;
    }, `${bad} 该被拒掉`);
  }
});

test("大流量下载照常流完：2 MiB 响应一字不少", async () => {
  const payload = Buffer.alloc(2 * 1024 * 1024, 0x61);
  const origin = http.createServer((request, response) => {
    response.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": payload.length });
    response.end(payload);
  });
  const originPort = await listen(origin);
  const proxy = await startHttpProxy({ toPort: originPort });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const response = await proxyRequest(bridge.port, "http://origin.example.test/big");
    assert.equal(response.status, 200);
    assert.equal(Buffer.byteLength(response.body), payload.length, "响应字节数不对");
    assert.equal(response.body, payload.toString("utf8"));
  } finally {
    await bridge.close();
  }
});

// ── HTTP 生命周期：响应完整性、客户端半关闭、100-continue、握手期收尾 ──
// 这几条盯的是「拿到响应头不算完」：响应体分几段、隔一会儿才到，桥必须把每一段都转完，
// 不能因为上游或客户端提前收了写端就把响应截断。

/** 假目标站：响应头先到，正文分成几段、段与段之间隔一会儿再发。 */
async function startDelayedOrigin({ framing = "chunked", parts = ["alpha-", "beta-", "gamma"], gapMs = 40 } = {}) {
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const wait = () => new Promise((resolve) => setTimeout(resolve, gapMs));
      if (framing === "chunked") {
        // 不给 Content-Length：Node 自动用分块编码，正文一段一段推出去
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.flushHeaders();
        for (const part of parts) {
          await wait();
          response.write(part);
        }
        response.end();
        return;
      }
      const body = parts.join("");
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(Buffer.byteLength(body)) });
      response.flushHeaders();
      const split = Math.ceil(Buffer.byteLength(body) / 2);
      response.write(body.slice(0, split));
      await wait();
      response.end(body.slice(split));
    });
  });
  return { port: await listen(server) };
}

/** 分块编码的响应：逐帧取出正文，用来比“几段是不是都到了”。 */
function chunkedBody(text) {
  const at = text.indexOf("\r\n\r\n");
  let rest = at < 0 ? "" : text.slice(at + 4);
  let out = "";
  for (;;) {
    const nl = rest.indexOf("\r\n");
    if (nl < 0) break;
    const size = Number.parseInt(rest.slice(0, nl), 16);
    if (!Number.isFinite(size) || size === 0) break;
    out += rest.slice(nl + 2, nl + 2 + size);
    rest = rest.slice(nl + 2 + size + 2);
  }
  return out;
}

/** 经桥发一条原始请求，读到连接结束为止；closeAfterWrite 是写完就半关闭自己的写端。 */
function rawThroughBridge(port, text, { closeAfterWrite = false } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(buffer.toString("latin1"));
    };
    const timer = setTimeout(() => finish(new Error("响应测试超时")), 10_000);
    socket.on("error", finish);
    socket.on("end", () => finish());
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
    });
    socket.once("connect", () => {
      socket.write(text);
      if (closeAfterWrite) socket.end(); // 半关闭：不再发，但还要读
    });
  });
}

/** 假目标站：收到 Expect: 100-continue 时先回 100，读完正文再回 200；reject 时直接回 400。 */
async function startContinueOrigin({ reject = false } = {}) {
  const seen = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push(body);
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(Buffer.byteLength(body)) });
      response.end(`uploaded:${body}`);
    });
  });
  server.on("checkContinue", (request, response) => {
    if (reject) {
      response.writeHead(400, { "Content-Type": "text/plain", "Content-Length": 9 });
      response.end("rejected!");
      return;
    }
    response.writeContinue();
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push(body);
      response.writeHead(200, { "Content-Type": "text/plain", "Content-Length": String(Buffer.byteLength(body)) });
      response.end(`uploaded:${body}`);
    });
  });
  return { port: await listen(server), seen };
}

/** 经桥走一遍 100-continue：头发出去等回信，收到 100 才发正文，最终响应读到底。 */
function continueUpload(port, body) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, "127.0.0.1");
    let buffer = Buffer.alloc(0);
    let settled = false;
    let sentBody = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else resolve(buffer.toString("latin1"));
    };
    const timer = setTimeout(() => finish(new Error("100-continue 测试超时")), 10_000);
    socket.on("error", finish);
    socket.on("end", () => finish());
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (sentBody) return;
      const match = /\r?\n\r?\n/.exec(buffer.toString("latin1"));
      if (!match) return;
      const status = Number(/^HTTP\/1\.[01]\s+(\d{3})/.exec(buffer.toString("latin1").slice(0, match.index))?.[1] ?? 0);
      sentBody = true;
      socket.write(body); // 上游回 100 就发正文；直接回最终响应也照发（对端会按分帧丢掉）
    });
    socket.once("connect", () => {
      socket.write(
        `POST http://origin.example.test/upload HTTP/1.1\r\nHost: origin.example.test\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n`,
      );
    });
  });
}

test("延迟分段的分块响应体：三段正文都要转完，不能拿到响应头就收工", async () => {
  const origin = await startDelayedOrigin({ framing: "chunked", parts: ["alpha-", "beta-", "gamma"] });
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const response = await rawThroughBridge(bridge.port, "GET http://origin.example.test/slow HTTP/1.1\r\nHost: origin.example.test\r\nConnection: close\r\n\r\n");
    assert.match(response, /^HTTP\/1\.[01] 200/);
    assert.equal(chunkedBody(response), "alpha-beta-gamma", "分块编码的三段正文都要到齐，拿到响应头不算完");
  } finally {
    await bridge.close();
  }
});

test("延迟分段的定长响应体：分两段发的正文也要拼完整", async () => {
  const origin = await startDelayedOrigin({ framing: "length", parts: ["0123456789abcdef"], gapMs: 40 });
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const response = await rawThroughBridge(bridge.port, "GET http://origin.example.test/slow HTTP/1.1\r\nHost: origin.example.test\r\nConnection: close\r\n\r\n");
    assert.match(response, /^HTTP\/1\.[01] 200/);
    assert.match(response, /0123456789abcdef/, "定长响应分两段发也要拼完整");
  } finally {
    await bridge.close();
  }
});

test("上游 socks5 隧道里的延迟分段响应：同样要转完整段", async () => {
  const origin = await startDelayedOrigin({ framing: "chunked", parts: ["one-", "two-", "three-"] });
  const proxy = await startSocks5ReplyProxy({ replyAddress: IPV4_REPLY, toPort: origin.port });
  const bridge = await createProxyBridge(`socks5://127.0.0.1:${proxy.port}`);
  try {
    const response = await rawThroughBridge(bridge.port, "GET http://origin.example.test/slow HTTP/1.1\r\nHost: origin.example.test\r\nConnection: close\r\n\r\n");
    assert.match(response, /^HTTP\/1\.[01] 200/);
    assert.equal(chunkedBody(response), "one-two-three-", "隧道里的分段正文也要到齐");
  } finally {
    await bridge.close();
  }
});

test("客户端写完请求就半关闭写端：仍然读回完整响应", async () => {
  const origin = await startDelayedOrigin({ framing: "chunked", parts: ["alpha-", "beta-", "gamma"] });
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const response = await rawThroughBridge(
      bridge.port,
      "POST http://origin.example.test/echo HTTP/1.1\r\nHost: origin.example.test\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello",
      { closeAfterWrite: true },
    );
    assert.match(response, /^HTTP\/1\.\d 200/, "半关闭之后还要给回响应");
    assert.equal(chunkedBody(response), "alpha-beta-gamma", "响应正文要完整");
  } finally {
    await bridge.close();
  }
});

test("Expect: 100-continue：上游的 100 转给客户端，正文照传，最终响应完整", async () => {
  const origin = await startContinueOrigin();
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const response = await continueUpload(bridge.port, "payload-123");
    assert.match(response, /100/, "上游的 100 Continue 要转给客户端");
    assert.match(response, /HTTP\/1\.[01] 200/, "正文发完后要给最终响应");
    assert.match(response, /uploaded:payload-123/, "最终响应正文要完整");
    assert.deepEqual(origin.seen, ["payload-123"], "目标站收到的正文就是客户端发的那份");
  } finally {
    await bridge.close();
  }
});

test("上游直接拒绝 100-continue：回 400，不挂在等正文上", async () => {
  const origin = await startContinueOrigin({ reject: true });
  const proxy = await startHttpProxy({ toPort: origin.port });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const response = await continueUpload(bridge.port, "payload-123");
    assert.match(response, /HTTP\/1\.[01] 400/, "拒绝要原样转回去");
    assert.match(response, /rejected!/, "拒绝的正文也要转回去");
    assert.deepEqual(origin.seen, [], "被拒绝时不该有请求落到目标站");
  } finally {
    await bridge.close();
  }
});

test("握手还没完成就关桥：在飞的连接立刻释放，不等上游超时", async () => {
  const origin = await startOrigin();
  const proxy = await startSocks5ReplyProxy({ replyAddress: IPV4_REPLY, toPort: origin.port, delayMs: 5_000 });
  const bridge = await createProxyBridge(`socks5://127.0.0.1:${proxy.port}`, { timeoutMs: 30_000 });
  const socket = net.connect(bridge.port, "127.0.0.1");
  await once(socket, "connect");
  socket.write("GET http://origin.example.test/x HTTP/1.1\r\nHost: origin.example.test\r\nConnection: close\r\n\r\n");
  await delay(200); // 上游握手还在等应答
  let closedAt = 0;
  const started = Date.now();
  socket.on("close", () => {
    closedAt = Date.now();
  });
  await bridge.close();
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 3_000);
    const check = () => {
      if (closedAt) {
        clearTimeout(timer);
        resolve();
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
  socket.destroy();
  assert.ok(closedAt > 0, "关桥之后在飞的连接要被释放");
  assert.ok(closedAt - started < 2_000, `关桥后 ${closedAt - started}ms 就释放了，不该等上游超时`);
  assert.equal(proxy.log.replies, 0, "关桥时上游还没应答，不该等到应答");
  await bridge.close();
});

test("CONNECT 请求头和首段数据在同一个包里：隧道建好后这段数据不丢", async () => {
  const received = [];
  const target = net.createServer((socket) => {
    socket.on("data", (chunk) => received.push(chunk.toString("utf8")));
    socket.on("error", () => {});
  });
  const targetPort = await listen(target);
  const proxy = await startHttpProxy({ toPort: targetPort });
  const bridge = await createProxyBridge(`http://127.0.0.1:${proxy.port}`);
  try {
    const socket = net.connect(bridge.port, "127.0.0.1");
    await once(socket, "connect");
    // 头和首段数据一起发：桥不能把 CONNECT 头之后的字节丢掉
    socket.write(`CONNECT 127.0.0.1:${targetPort} HTTP/1.1\r\nHost: 127.0.0.1:${targetPort}\r\n\r\nPING`);
    await delay(300);
    socket.write("GET /after HTTP/1.1\r\nHost: inside.example\r\nConnection: close\r\n\r\n");
    await delay(300);
    socket.destroy();
    assert.ok(received.join("").includes("PING"), `隧道里收到了：${JSON.stringify(received.join(""))}`);
    assert.ok(received.join("").includes("/after"), "隧道后续的请求也照送");
  } finally {
    await bridge.close();
  }
});

// ── 取消与收尾：客户端 RST、握手期取消、close() 之后的过期上报 ──

// 假上游：接了 TCP 之后一个字节都不发。当 https 上游用时，TLS 握手就一直挂着
// （客户端发完 ClientHello 等 ServerHello），正好造「在飞的上游连接」这种场景。
async function startStalledUpstream() {
  const sockets = new Set();
  let closed = 0;
  const server = net.createServer((socket) => {
    sockets.add(socket);
    // 请求照读（真上游就是这样）：不读的话这条连接停在 paused，对端关了它感觉不到，
    // 关不掉也计数不到，测的就成了假上游而不是桥。
    socket.on("data", () => {});
    socket.on("error", () => {});
    socket.on("close", () => {
      sockets.delete(socket);
      closed++;
    });
  });
  const port = await listen(server);
  return { port, get open() { return sockets.size; }, get closed() { return closed; } };
}

// 轮询等一个异步事件发生，不用固定延时凑时长
async function until(predicate, timeoutMs = 1_500) {
  const started = Date.now();
  while (!predicate() && Date.now() - started < timeoutMs) await delay(20);
  return Date.now() - started;
}

// 客户端发 TCP RST 是明确取消（不是半关闭等响应），在飞的上游连接要立刻收掉
test("慢握手期间客户端发 RST：在飞的上游连接立刻释放，不等握手走完", async () => {
  const origin = await startOrigin();
  const proxy = await startSocks5ReplyProxy({ replyAddress: IPV4_REPLY, toPort: origin.port, delayMs: 1_500 });
  const bridge = await createProxyBridge(`socks5://127.0.0.1:${proxy.port}`, { timeoutMs: 10_000 });
  try {
    const socket = net.connect(bridge.port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("GET http://origin.example.test/hello HTTP/1.1\r\nHost: origin.example.test\r\n\r\n");
    await delay(80); // 上游还在慢慢握手
    socket.resetAndDestroy();
    const elapsed = await until(() => proxy.log.closed >= 1);
    assert.ok(proxy.log.closed >= 1, "上游连接在握手期没被释放");
    assert.ok(elapsed < 1_000, `上游连接拖到握手快结束才收掉，用了 ${elapsed}ms`);
    assert.equal(origin.seen.length, 0, "客户端都取消了，目标站不该收到请求");
  } finally {
    await bridge.close();
  }
});

test("上游挂着不回响应时客户端发 RST：上游连接立刻释放", async () => {
  const upstream = await startStalledUpstream();
  const bridge = await createProxyBridge(`http://127.0.0.1:${upstream.port}`, { timeoutMs: 10_000 });
  try {
    const socket = net.connect(bridge.port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("GET http://origin.example.test/hello HTTP/1.1\r\nHost: origin.example.test\r\n\r\n");
    await delay(80); // 请求已发出去，桥正在等响应
    socket.resetAndDestroy();
    const elapsed = await until(() => upstream.closed >= 1);
    assert.ok(upstream.closed >= 1, "上游连接没被释放");
    assert.ok(elapsed < 1_000, `上游连接拖了 ${elapsed}ms 才收掉`);
  } finally {
    await bridge.close();
  }
});

// close() 收掉在飞的连接时只触发 close、不触发 error：不接住的话，握手期的
// Promise 和定时器要悬到超时才结束，close() 很久之后还会冒出一条超时错误
test("上游 TLS 握手挂住时关桥：连接立刻释放，close() 之后不再报过期超时", async () => {
  const upstream = await startStalledUpstream();
  const errors = [];
  const bridge = await createProxyBridge(`https://127.0.0.1:${upstream.port}`, {
    tls: { ca: cert },
    timeoutMs: 1_200,
    onError: (error) => errors.push(error),
  });
  const socket = net.connect(bridge.port, "127.0.0.1");
  await once(socket, "connect");
  socket.write("GET http://origin.example.test/hello HTTP/1.1\r\nHost: origin.example.test\r\n\r\n");
  await delay(80); // 上游握手还挂着
  await bridge.close();
  const elapsed = await until(() => upstream.open === 0);
  assert.equal(upstream.open, 0, `close() 要把在飞的上游连接收掉（等了 ${elapsed}ms 还在）`);
  // 等过 timeoutMs 再核对：桥都关了，不该再冒出超时错误
  await delay(1_600);
  assert.deepEqual(errors, [], `close() 之后还报了过期错误：${JSON.stringify(errors)}`);
});
