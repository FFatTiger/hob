import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { PluginProviderView, PluginSignInSessionView } from "../../shared/types.ts";
import "../src/components/plugins.css";
import { ProviderSignInCard } from "../src/components/PluginProviders.tsx";

const PROVIDERS: Record<string, { pluginId: string; provider: PluginProviderView }> = {
  "cf-prompts": {
    pluginId: "cloudflare-workers-ai",
    provider: {
      hobProviderId: "plugin-cloudflare-workers-ai",
      providerId: "cloudflare-workers-ai",
      name: "Cloudflare Workers AI",
      single: false,
      methods: [
        {
          index: 0,
          type: "api",
          label: "Cloudflare API Token (requires Workers AI:Edit permission)",
          hasPrompts: true,
          hasAuthorize: true,
        },
      ],
      accounts: [],
      models: [],
      usageSupported: true,
    },
  },
  "sap-keyless-prompts": {
    pluginId: "sap-aicore",
    provider: {
      hobProviderId: "plugin-sap-aicore",
      providerId: "sap-aicore",
      name: "SAP AI Core",
      single: false,
      methods: [
        {
          index: 0,
          type: "api",
          keyless: true,
          label: "SAP AI Core credential file",
          hasPrompts: true,
          hasAuthorize: true,
        },
      ],
      accounts: [],
      models: [],
      usageSupported: false,
    },
  },
  "litellm-prompts-and-key": {
    pluginId: "litellm",
    provider: {
      hobProviderId: "plugin-litellm",
      providerId: "litellm",
      name: "LiteLLM",
      single: false,
      methods: [
        {
          index: 0,
          type: "api",
          label: "LiteLLM API Key",
          placeholder: "sk-...",
          hasPrompts: true,
          hasAuthorize: false,
        },
      ],
      accounts: [],
      models: [],
      usageSupported: true,
    },
  },
  "multi-methods": {
    pluginId: "demo-multi",
    provider: {
      hobProviderId: "plugin-demo-multi",
      providerId: "demo-multi",
      name: "Demo Multi",
      single: false,
      methods: [
        { index: 0, type: "api", label: "API Key", placeholder: "perm-...", hasPrompts: false, hasAuthorize: false },
        { index: 1, type: "api", label: "Refresh token", hasPrompts: true, hasAuthorize: true },
        { index: 2, type: "api", keyless: true, label: "Free tier", hasPrompts: false, hasAuthorize: true },
        { index: 3, type: "oauth", label: "OAuth PAT", hasPrompts: true, hasAuthorize: true },
      ],
      accounts: [],
      models: [],
      usageSupported: false,
    },
  },
};

function Fixture() {
  const params = new URLSearchParams(location.search);
  const scenario = params.get("scenario") || "cf-prompts";
  const item = PROVIDERS[scenario] ?? PROVIDERS["cf-prompts"]!;
  const [session, setSession] = useState<PluginSignInSessionView | undefined>(undefined);
  const [events, setEvents] = useState<string[]>([]);

  return (
    <main style={{ maxWidth: 680, margin: "24px auto", padding: "0 16px" }}>
      <ProviderSignInCard
        pluginId={item.pluginId}
        provider={item.provider}
        session={session}
        onSessionChange={(next) => {
          setSession(next);
          if (next) setEvents((list) => [...list, `session:${next.kind}:${next.status}`]);
        }}
        onCliChange={() => {}}
        onDone={() => setEvents((list) => [...list, "done"])}
        onCancel={() => setEvents((list) => [...list, "cancel"])}
      />
      <output id="events">{events.join(",")}</output>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Fixture />);
