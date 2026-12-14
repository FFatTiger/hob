import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const mode = process.env.FAKE_CRED_MODE || "ok";
const delayMs = Number(process.env.FAKE_CRED_DELAY_MS || "0");
const secretLeak = process.env.FAKE_CRED_SECRET_LEAK || "";
const supportsPasskeys = process.env.FAKE_CRED_PASSKEYS === "1";
const logins = (() => {
  try { return JSON.parse(process.env.FAKE_CRED_LOGINS || "[]"); }
  catch { return []; }
})();

const meta = (role) => ({
  ui: { visibility: ["app"] },
  "hob/credentials": supportsPasskeys && ["list", "secret", "save"].includes(role) ? { role, passkeys: true } : role,
});

const server = new McpServer({ name: "fake-cred", version: "1.0.0" }, { capabilities: { tools: {} } });

server.registerTool("credentials_list", { inputSchema: z.object({}), _meta: meta("list") }, async () => {
  if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
  if (mode === "locked") {
    return { isError: true, content: [{ type: "text", text: `Vault is locked. BW_SESSION=${secretLeak || "sess-raw-999"}` }] };
  }
  if (mode === "needs_login") {
    return { isError: true, content: [{ type: "text", text: "You are not logged in." }] };
  }
  if (mode === "unauthorized") {
    return { isError: true, content: [{ type: "text", text: "Access denied for this vault." }] };
  }
  if (mode === "error_secret") {
    return {
      isError: true,
      content: [{
        type: "text",
        text: `Upstream error password=${secretLeak || "TopSecret#99"} Bearer tok_live_888 otpauth://totp/Ex:u?secret=JBSWY3DPEHPK3PXP\n    at secretFn (/internal/secret.js:42:9)`,
      }],
    };
  }
  if (mode === "bad_shape") {
    return { content: [], structuredContent: { logins: "not-an-array" } };
  }
  return { content: [], structuredContent: { logins } };
});

server.registerTool("credentials_secret", { inputSchema: z.object({ id: z.string() }), _meta: meta("secret") }, async ({ id }) => {
  const found = logins.find((item) => String(item.id) === id);
  return {
    content: [],
    structuredContent: {
      username: found?.username ?? "user@example.test",
      password: "fake-secret-password",
    },
  };
});

server.registerTool("credentials_save", {
  inputSchema: z.object({ id: z.string().optional(), name: z.string(), uris: z.array(z.string()), username: z.string(), password: z.string() }),
  _meta: meta("save"),
}, async ({ id }) => ({ content: [], structuredContent: { id: id || "saved-1" } }));

await server.connect(new StdioServerTransport());
