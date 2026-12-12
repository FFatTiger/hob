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

const openServers = [];
after(async () => {
  for (const { server, sockets } of openServers) {
    // 先把还开着的双向连接断掉：不断的话 server.close 会一直等，测试挂在这里
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function listen(server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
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
        if (name === "proxy-authorization" || name === "connection" || name === "proxy-connection" || name === "keep-alive") continue;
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
