// 一个不用装依赖的 MCP 服务：标准输入一行一条 JSON-RPC，标准输出一行一条回复。日志写 stderr，写到标准输出会打乱协议。
import { createInterface } from "node:readline";

const { API_KEY, UNIT = "celsius" } = process.env;

const tools = {
  current: {
    description: "查一个城市现在的天气。",
    inputSchema: { type: "object", properties: { city: { type: "string", description: "城市名" } }, required: ["city"] },
    async run({ city }) {
      const url = `https://weather.example/v1/now?q=${encodeURIComponent(city)}&unit=${UNIT}`;
      const reply = await fetch(url, { headers: { Authorization: `Bearer ${API_KEY}` }, signal: AbortSignal.timeout(10_000) });
      if (!reply.ok) throw new Error(`天气服务返回 ${reply.status}：${(await reply.text()).slice(0, 200)}`);
      return await reply.text();
    },
  },
};

async function answer(method, params) {
  if (method === "initialize") return { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "my-weather", version: "1.0.0" } };
  if (method === "ping") return {};
  if (method === "tools/list") return { tools: Object.entries(tools).map(([name, { description, inputSchema }]) => ({ name, description, inputSchema })) };
  if (method === "tools/call") {
    try { return { content: [{ type: "text", text: await tools[params.name].run(params.arguments ?? {}) }] }; }
    catch (error) { return { content: [{ type: "text", text: error.message }], isError: true }; }
  }
  throw Object.assign(new Error(`没有这个方法：${method}`), { code: -32601 });
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) continue; // 通知，不用回
  // 不等上一条做完：几个工具可能同时在跑
  answer(method, params).then(
    (result) => ({ result }),
    (error) => ({ error: { code: error.code ?? -32603, message: error.message } }),
  ).then((reply) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...reply })}\n`));
}
