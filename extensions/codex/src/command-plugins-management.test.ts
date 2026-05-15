import { describe, expect, it } from "vitest";
import {
  handleCodexPluginsSubcommand,
  type CodexPluginConfigEntry,
  type CodexPluginsManagementIO,
} from "./command-plugins-management.js";

function inMemoryIO(
  initial: Record<string, CodexPluginConfigEntry> = {},
): CodexPluginsManagementIO & {
  current: () => Record<string, CodexPluginConfigEntry>;
} {
  const store: Record<string, CodexPluginConfigEntry> = JSON.parse(JSON.stringify(initial));
  return {
    current: () => JSON.parse(JSON.stringify(store)),
    readConfig: () => Promise.resolve({ plugins: JSON.parse(JSON.stringify(store)) }),
    mutate: async (update) => {
      update(store);
    },
  };
}

const fakeCtx = {
  args: "",
  config: {},
} as never;

describe("Codex /codex plugins subcommand", () => {
  it("lists configured plugins with on or off markers and explains the underlying file", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
      documents: {
        enabled: false,
        marketplaceName: "openai-primary-runtime",
        pluginName: "documents",
      },
    });

    const result = await handleCodexPluginsSubcommand(fakeCtx, ["list"], io);
    expect(result.text).toContain("ON   chrome");
    expect(result.text).toContain("OFF  documents");
    expect(result.text).toContain("openclaw.json");
  });

  it("enables and disables a configured plugin and reflects the change in subsequent reads", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
    });

    const disabled = await handleCodexPluginsSubcommand(fakeCtx, ["disable", "chrome"], io);
    expect(disabled.text).toContain("disabled");
    expect(io.current().chrome.enabled).toBe(false);

    const enabled = await handleCodexPluginsSubcommand(fakeCtx, ["enable", "chrome"], io);
    expect(enabled.text).toContain("enabled");
    expect(io.current().chrome.enabled).toBe(true);
  });

  it("toggle flips the current state", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
    });
    await handleCodexPluginsSubcommand(fakeCtx, ["toggle", "chrome"], io);
    expect(io.current().chrome.enabled).toBe(false);
    await handleCodexPluginsSubcommand(fakeCtx, ["toggle", "chrome"], io);
    expect(io.current().chrome.enabled).toBe(true);
  });

  it("remove deletes the entry entirely", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
    });
    await handleCodexPluginsSubcommand(fakeCtx, ["remove", "chrome"], io);
    expect(io.current()).not.toHaveProperty("chrome");
  });

  it("add creates a new entry and rejects unknown marketplaces", async () => {
    const io = inMemoryIO();
    const ok = await handleCodexPluginsSubcommand(
      fakeCtx,
      ["add", "documents", "openai-primary-runtime", "documents"],
      io,
    );
    expect(ok.text).toContain("Added 'documents'");
    expect(io.current().documents).toEqual({
      enabled: true,
      marketplaceName: "openai-primary-runtime",
      pluginName: "documents",
    });

    const rejected = await handleCodexPluginsSubcommand(
      fakeCtx,
      ["add", "rogue", "third-party", "rogue"],
      io,
    );
    expect(rejected.text).toContain("not allowed");
    expect(io.current()).not.toHaveProperty("rogue");
  });

  it("reports when a target plugin is not configured rather than silently no-oping", async () => {
    const io = inMemoryIO();
    const result = await handleCodexPluginsSubcommand(fakeCtx, ["disable", "chrome"], io);
    expect(result.text).toContain("not configured");
  });

  it("returns a picker when 'disable' is called without a target", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
      documents: {
        enabled: false,
        marketplaceName: "openai-primary-runtime",
        pluginName: "documents",
      },
      "hugging-face": {
        enabled: true,
        marketplaceName: "openai-curated",
        pluginName: "hugging-face",
      },
    });

    const result = await handleCodexPluginsSubcommand(fakeCtx, ["disable"], io);
    expect(result.text).toContain("Pick a Codex sub-plugin to disable");
    // Filter to enabled-only: chrome and hugging-face show, documents (OFF) does not.
    expect(result.text).toContain("chrome");
    expect(result.text).toContain("hugging-face");
    expect(result.text).not.toContain("1. documents");

    expect(result.presentation).toBeDefined();
    expect(result.presentation?.blocks).toHaveLength(2);
    const buttonsBlock = result.presentation?.blocks.find((b) => b.type === "buttons");
    expect(buttonsBlock).toBeDefined();
    if (buttonsBlock && buttonsBlock.type === "buttons") {
      // Plugin entries + trailing back button to the plugins menu.
      expect(buttonsBlock.buttons.map((b) => b.label)).toEqual([
        "chrome",
        "hugging-face",
        "← back",
      ]);
      expect(buttonsBlock.buttons[0].value).toBe("/codex plugins disable chrome");
      expect(buttonsBlock.buttons.find((b) => b.label === "← back")?.value).toBe(
        "/codex plugins menu",
      );
    }

    // Telegram-specific inline keyboard payload so the button render path on Telegram
    // matches /model rather than falling back to plain text. The `tgcmd:` prefix is what
    // routes the click as a native slash command, which is what keeps the reply path live.
    const telegramChannel = (result.channelData as { telegram?: { buttons?: unknown } } | undefined)
      ?.telegram;
    expect(telegramChannel?.buttons).toEqual([
      [{ text: "chrome", callback_data: "tgcmd:/codex plugins disable chrome" }],
      [{ text: "hugging-face", callback_data: "tgcmd:/codex plugins disable hugging-face" }],
      [{ text: "← back", callback_data: "cdx_plugins_menu" }],
    ]);
  });

  it("returns a picker for 'enable' that only lists disabled plugins", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
      documents: {
        enabled: false,
        marketplaceName: "openai-primary-runtime",
        pluginName: "documents",
      },
    });

    const result = await handleCodexPluginsSubcommand(fakeCtx, ["enable"], io);
    expect(result.text).toContain("Pick a Codex sub-plugin to enable");
    expect(result.text).toContain("documents");
    expect(result.text).not.toContain("chrome");

    const buttonsBlock = result.presentation?.blocks.find((b) => b.type === "buttons");
    if (buttonsBlock && buttonsBlock.type === "buttons") {
      // Plugin entries + trailing back button.
      expect(buttonsBlock.buttons.map((b) => b.value)).toEqual([
        "/codex plugins enable documents",
        "/codex plugins menu",
      ]);
    }
  });

  it("returns a picker for 'remove' that lists every configured plugin regardless of state", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
      documents: {
        enabled: false,
        marketplaceName: "openai-primary-runtime",
        pluginName: "documents",
      },
    });

    const result = await handleCodexPluginsSubcommand(fakeCtx, ["remove"], io);
    expect(result.text).toContain("Pick a Codex sub-plugin to remove");
    expect(result.text).toContain("chrome");
    expect(result.text).toContain("documents");
  });

  it("returns a sub-action picker (list/enable/disable/toggle/help) when 'menu' is invoked", async () => {
    const io = inMemoryIO({
      chrome: { enabled: true, marketplaceName: "openai-bundled", pluginName: "chrome" },
    });
    const result = await handleCodexPluginsSubcommand(fakeCtx, ["menu"], io);
    expect(result.text).toContain("Codex plugins. Pick a sub-action");
    expect(result.text).toContain("/codex plugins list");
    expect(result.text).toContain("/codex plugins enable");
    expect(result.text).toContain("/codex plugins disable");
    expect(result.text).toContain("/codex plugins toggle");
    // Two intentional omissions: computer-use (auto-populates, appears in dynamic
    // pickers) and remove (destructive with non-obvious recovery; stays typeable).
    expect(result.text).not.toContain("/codex computer-use menu");
    expect(result.text).not.toContain("/codex plugins remove");
    expect(result.text).toContain("/codex plugins help");
    // Picker no longer mentions the marketplace add command (it lives in /codex plugins help
    // instead, since add takes 3 args and can't be picker-ed).
    expect(result.text).not.toContain("add <name> <marketplace> <pluginName>");
    expect(result.text).toContain("/codex plugins help");
    expect(result.text).toContain("Type '/codex' to go back to the main menu.");
    const buttonsBlock = result.presentation?.blocks.find((b) => b.type === "buttons");
    expect(buttonsBlock).toBeDefined();
    if (buttonsBlock && buttonsBlock.type === "buttons") {
      expect(buttonsBlock.buttons.map((b) => b.label)).toEqual([
        "list",
        "enable",
        "disable",
        "toggle",
        "help",
        "← back",
      ]);
      // Back goes to the top-level /codex picker.
      expect(buttonsBlock.buttons.find((b) => b.label === "← back")?.value).toBe("/codex");
    }
    const tg = (result.channelData as { telegram?: { buttons?: unknown } } | undefined)?.telegram;
    const rows = tg?.buttons as Array<Array<{ text: string; callback_data: string }>> | undefined;
    expect(rows).toEqual([
      // Navigation buttons (enable/disable/toggle) use the cdx_* prefix so the
      // bot edits the picker message in place. List and help fire as real chat
      // commands (tgcmd:) because they produce content replies.
      [{ text: "list", callback_data: "tgcmd:/codex plugins list" }],
      [{ text: "enable", callback_data: "cdx_picker_enable" }],
      [{ text: "disable", callback_data: "cdx_picker_disable" }],
      [{ text: "toggle", callback_data: "cdx_picker_toggle" }],
      [{ text: "help", callback_data: "tgcmd:/codex plugins help" }],
      [{ text: "← back", callback_data: "cdx_top" }],
    ]);
  });

  it("treats 'actions' as an alias for 'menu' to ease discoverability", async () => {
    const io = inMemoryIO();
    const result = await handleCodexPluginsSubcommand(fakeCtx, ["actions"], io);
    expect(result.text).toContain("Codex plugins. Pick a sub-action");
  });

  it("returns an empty-state message when 'disable' is called and no plugins are enabled", async () => {
    const io = inMemoryIO({
      chrome: { enabled: false, marketplaceName: "openai-bundled", pluginName: "chrome" },
    });

    const result = await handleCodexPluginsSubcommand(fakeCtx, ["disable"], io);
    expect(result.text).toContain("No enabled Codex sub-plugins to disable");
    expect(result.presentation).toBeUndefined();
  });

  it("help lists every supported verb", async () => {
    const io = inMemoryIO();
    const result = await handleCodexPluginsSubcommand(fakeCtx, ["help"], io);
    expect(result.text).toContain("/codex plugins enable");
    expect(result.text).toContain("/codex plugins disable");
    expect(result.text).toContain("/codex plugins toggle");
    expect(result.text).toContain("/codex plugins remove");
    expect(result.text).toContain("/codex plugins add");
    expect(result.text).toContain("openclaw.json");
    expect(result.text).toContain("never to ~/.codex/config.toml");
  });
});
