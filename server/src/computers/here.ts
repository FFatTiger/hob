// 在运行 Hob 的这台机器上起编程助手：用 agent.ts 的 serveComputer 当对面，两头用 duplexPair 接成一条 HTTP/2 连接。
// 这样起进程、写文件、停止和接入的电脑走同一套代码，环境变量从登录 shell 取，不带 Hob 自己的变量。
import type { ClientHttp2Session } from "node:http2";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { cacheDir } from "../config.ts";
import { http2Client } from "../sandbox/remote.ts";
import { LINK_WINDOW } from "../sandbox/wire.ts";
import { loginEnv, serveComputer } from "./agent.ts";
import { Computer, greetComputer, type ComputerInfo, type ComputerLink, type Connection } from "./hub.ts";
import { programInfo } from "./program.ts";

const LOST = "本机连接已关闭，没有跑完的命令已经结束。";
const HELLO_MS = 30_000;

export interface HereOptions {
  home: string;
  /** 不写就从登录 shell 取一次（loginEnv） */
  env?: NodeJS.ProcessEnv;
}

export interface HereLink extends ComputerLink {
  /** 当前传给子进程的环境变量；可以直接改里面的键，也可以重新从登录 shell 取 */
  readonly env: NodeJS.ProcessEnv;
  readonly closed: boolean;
  refreshEnv(): Promise<void>;
  close(): void;
}

class HereComputer extends Computer implements HereLink {
  constructor(
    private readonly http2: ClientHttp2Session,
    connection: Connection,
    info: ComputerInfo,
    readonly env: NodeJS.ProcessEnv,
    readonly close: () => void,
  ) {
    super(connection, info, undefined);
  }

  get closed(): boolean {
    return this.http2.destroyed || this.http2.closed;
  }

  async refreshEnv(): Promise<void> {
    const fresh = await loginEnv();
    for (const key of Object.keys(this.env)) delete this.env[key];
    Object.assign(this.env, fresh);
  }
}

export async function openHere(options: HereOptions): Promise<HereLink> {
  const env: NodeJS.ProcessEnv = options.env ? { ...options.env } : await loginEnv();
  const base = join(cacheDir(options.home), "here");
  const about = programInfo();
  const { server, end } = serveComputer({
    url: "",
    token: "",
    version: about.version,
    env,
    engineDir: join(base, "engine"),
    dataDir: join(base, "data"),
    log: () => {},
    say: () => {},
  });

  const [clientStream, serverStream] = duplexPair();
  clientStream.on("error", () => {});
  serverStream.on("error", () => {});
  server.emit("connection", serverStream);
  const http2 = http2Client(clientStream);
  http2.setLocalWindowSize(LINK_WINDOW);
  const connection: Connection = { http2, lost: LOST, nextId: 0, exposed: new Map() };

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    end();
    http2.destroy();
    clientStream.destroy();
    serverStream.destroy();
    server.close();
  };
  http2.on("close", close);
  serverStream.on("close", close);

  const late = setTimeout(close, HELLO_MS);
  late.unref();
  try {
    const info = await greetComputer(connection, about);
    return new HereComputer(http2, connection, info, env, close);
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(late);
  }
}
