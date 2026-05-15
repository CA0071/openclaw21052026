import type { PluginCommandContext, PluginCommandResult } from "openclaw/plugin-sdk/plugin-entry";
import {
  CODEX_PLUGINS_MARKETPLACE_NAMES,
  isCodexPluginsMarketplaceName,
  type CodexPluginsMarketplaceName,
} from "./app-server/config.js";

/**
 * Lightweight read/write surface over the Openclaw config file. Plugged in by
 * the command registration site so this module stays decoupled from the
 * concrete `mutateConfigFile` import in tests.
 */
export type CodexPluginsManagementIO = {
  readConfig: () => Promise<{
    plugins?: Record<string, CodexPluginConfigEntry>;
  }>;
  mutate: (update: (block: Record<string, CodexPluginConfigEntry>) => void) => Promise<void>;
};

export type CodexPluginConfigEntry = {
  enabled?: boolean;
  marketplaceName?: string;
  pluginName?: string;
  allow_destructive_actions?: boolean;
};

const RESTART_HINT = "Run 'openclaw gateway restart' to load the new policy.";

export async function handleCodexPluginsSubcommand(
  _ctx: PluginCommandContext,
  rest: string[],
  io: CodexPluginsManagementIO,
): Promise<PluginCommandResult> {
  const [verb = "list", ...args] = rest;
  const normalized = verb.toLowerCase();
  if (normalized === "help") {
    return { text: buildPluginsHelp() };
  }

  if (normalized === "list" || normalized === "ls") {
    const current = await io.readConfig();
    return { text: formatPluginList(current.plugins ?? {}) };
  }

  const target = args[0];
  if (!target) {
    return {
      text: `Usage: /codex plugins ${normalized} <name>${
        normalized === "add" ? " <marketplace> <pluginName>" : ""
      }`,
    };
  }

  if (normalized === "enable" || normalized === "disable") {
    const wantEnabled = normalized === "enable";
    const current = (await io.readConfig()).plugins ?? {};
    if (!current[target]) {
      return {
        text: `Codex sub-plugin '${target}' is not configured. Try '/codex plugins add ${target} <marketplace> <pluginName>'.`,
      };
    }
    await io.mutate((block) => {
      block[target] = { ...block[target], enabled: wantEnabled };
    });
    return {
      text: `${target}: ${wantEnabled ? "enabled" : "disabled"} in openclaw.json. ${RESTART_HINT}`,
    };
  }

  if (normalized === "toggle") {
    const current = (await io.readConfig()).plugins ?? {};
    if (!current[target]) {
      return { text: `Codex sub-plugin '${target}' is not configured.` };
    }
    const wantEnabled = current[target].enabled === false;
    await io.mutate((block) => {
      block[target] = { ...block[target], enabled: wantEnabled };
    });
    return {
      text: `${target}: ${wantEnabled ? "OFF -> ON" : "ON -> OFF"}. ${RESTART_HINT}`,
    };
  }

  if (normalized === "remove" || normalized === "rm") {
    const current = (await io.readConfig()).plugins ?? {};
    if (!current[target]) {
      return { text: `Codex sub-plugin '${target}' is not configured; nothing to remove.` };
    }
    await io.mutate((block) => {
      delete block[target];
    });
    return {
      text: `Removed '${target}' from openclaw.json. ${RESTART_HINT}`,
    };
  }

  if (normalized === "add") {
    const [marketplace, pluginName] = args.slice(1);
    if (!marketplace || !pluginName) {
      return {
        text:
          `Usage: /codex plugins add <name> <marketplace> <pluginName>\n` +
          `marketplace must be one of: ${CODEX_PLUGINS_MARKETPLACE_NAMES.join(", ")}`,
      };
    }
    if (!isCodexPluginsMarketplaceName(marketplace)) {
      return {
        text:
          `marketplace '${marketplace}' is not allowed. Must be one of: ` +
          CODEX_PLUGINS_MARKETPLACE_NAMES.join(", "),
      };
    }
    const typedMarketplace: CodexPluginsMarketplaceName = marketplace;
    await io.mutate((block) => {
      block[target] = {
        enabled: true,
        marketplaceName: typedMarketplace,
        pluginName,
      };
    });
    return {
      text:
        `Added '${target}' (${pluginName} from ${typedMarketplace}) to openclaw.json. ` +
        RESTART_HINT,
    };
  }

  return {
    text: `Unknown /codex plugins subcommand: ${verb}\n\n${buildPluginsHelp()}`,
  };
}

export function buildPluginsHelp(): string {
  return [
    "Codex sub-plugin management (writes only to ~/.openclaw/openclaw.json, never to ~/.codex/config.toml):",
    "- /codex plugins                  (alias for list)",
    "- /codex plugins list             show all configured Codex sub-plugins",
    "- /codex plugins enable <name>    enable a configured sub-plugin",
    "- /codex plugins disable <name>   disable a configured sub-plugin",
    "- /codex plugins toggle <name>    flip the current state",
    "- /codex plugins add <name> <marketplace> <pluginName>",
    "                                  add a new sub-plugin entry. <marketplace> must be one of: " +
      CODEX_PLUGINS_MARKETPLACE_NAMES.join(", "),
    "- /codex plugins remove <name>    remove the entry entirely",
    "- /codex plugins help             this help",
  ].join("\n");
}

export function formatPluginList(plugins: Record<string, CodexPluginConfigEntry>): string {
  const keys = Object.keys(plugins).sort();
  if (keys.length === 0) {
    return "No Codex sub-plugins configured under plugins.entries.codex.config.codexPlugins.plugins";
  }
  const rows = keys.map((key) => {
    const entry = plugins[key] ?? {};
    const state = entry.enabled === false ? "OFF" : "ON ";
    const pluginName = entry.pluginName ?? key;
    const marketplace = entry.marketplaceName ?? "?";
    return { key, state, pluginName, marketplace };
  });
  const keyW = Math.max(...rows.map((r) => r.key.length));
  const pluginW = Math.max(...rows.map((r) => r.pluginName.length));
  return [
    "Codex sub-plugins in Openclaw config (~/.openclaw/openclaw.json):",
    "",
    ...rows.map(
      (r) =>
        `  ${r.state}  ${r.key.padEnd(keyW)}  ${r.pluginName.padEnd(pluginW)}  [${r.marketplace}]`,
    ),
    "",
    "Run 'openclaw gateway restart' to load any policy changes.",
  ].join("\n");
}
