import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import type { RuntimeEnv } from "../runtime.js";
import type { DoctorPrompter } from "./doctor-prompter.js";
import type { DoctorRepairMode } from "./doctor-repair-mode.js";

const runExec = vi.fn();
const note = vi.fn();
const inspectLegacySandboxRegistryFiles = vi.fn();
const migrateLegacySandboxRegistryFiles = vi.fn();

vi.mock("../process/exec.js", () => ({
  runExec,
  runCommandWithTimeout: vi.fn(),
}));

vi.mock("../agents/sandbox.js", () => ({
  DEFAULT_SANDBOX_BROWSER_IMAGE: "browser-image",
  DEFAULT_SANDBOX_COMMON_IMAGE: "common-image",
  DEFAULT_SANDBOX_IMAGE: "default-image",
  resolveSandboxScope: vi.fn(() => "shared"),
}));

vi.mock("../agents/sandbox/registry.js", () => ({
  inspectLegacySandboxRegistryFiles,
  migrateLegacySandboxRegistryFiles,
}));

vi.mock("../terminal/note.js", () => ({
  note,
}));

const {
  collectSandboxScopeWarnings,
  detectSandboxImageIssues,
  detectSandboxRegistryFileIssues,
  maybeRepairSandboxImages,
  maybeRepairSandboxRegistryFiles,
  repairSandboxImages,
} = await import("./doctor-sandbox.js");

describe("maybeRepairSandboxImages", () => {
  const mockRuntime: RuntimeEnv = {
    log: vi.fn(),
    error: vi.fn(),
    exit: vi.fn(),
  };

  const mockPrompter: DoctorPrompter = {
    confirmRuntimeRepair: vi.fn().mockResolvedValue(false),
    repairMode: {
      shouldRepair: false,
      shouldForce: false,
      nonInteractive: false,
      canPrompt: true,
      updateInProgress: false,
    } satisfies DoctorRepairMode,
  } as unknown as DoctorPrompter;

  beforeEach(() => {
    vi.clearAllMocks();
    inspectLegacySandboxRegistryFiles.mockResolvedValue([]);
    migrateLegacySandboxRegistryFiles.mockResolvedValue([]);
  });

  function createSandboxConfig(mode: "off" | "all" | "non-main"): OpenClawConfig {
    return {
      agents: {
        defaults: {
          sandbox: {
            mode,
          },
        },
      },
    };
  }

  async function runSandboxRepair(params: {
    mode: "off" | "all" | "non-main";
    dockerAvailable: boolean;
  }) {
    if (params.dockerAvailable) {
      runExec.mockResolvedValue({ stdout: "24.0.0", stderr: "" });
    } else {
      runExec.mockRejectedValue(new Error("Docker not installed"));
    }
    await maybeRepairSandboxImages(createSandboxConfig(params.mode), mockRuntime, mockPrompter);
  }

  function firstNoteCall() {
    const noteCall = note.mock.calls[0];
    if (noteCall === undefined) {
      throw new Error("expected sandbox warning note");
    }
    return noteCall;
  }

  it("warns when sandbox mode is enabled but Docker is not available", async () => {
    await runSandboxRepair({ mode: "non-main", dockerAvailable: false });

    // The warning should clearly indicate sandbox is enabled but won't work
    expect(note).toHaveBeenCalled();
    const noteCall = firstNoteCall();
    const message = noteCall[0] as string;

    // The message should warn that sandbox mode won't function, not just "skipping checks"
    expect(message).toMatch(/sandbox.*mode.*enabled|sandbox.*won.*work|docker.*required/i);
    // Should NOT just say "skipping sandbox image checks" - that's too mild
    expect(message).not.toBe("Docker not available; skipping sandbox image checks.");
  });

  it("warns when sandbox mode is 'all' but Docker is not available", async () => {
    await runSandboxRepair({ mode: "all", dockerAvailable: false });

    expect(note).toHaveBeenCalled();
    const noteCall = firstNoteCall();
    const message = noteCall[0] as string;

    // Should warn about the impact on sandbox functionality
    expect(message).toMatch(/sandbox|docker/i);
  });

  it("does not warn when sandbox mode is off", async () => {
    await runSandboxRepair({ mode: "off", dockerAvailable: false });

    // No warning needed when sandbox is off
    expect(note).not.toHaveBeenCalled();
  });

  it("does not warn when Docker is available", async () => {
    await runSandboxRepair({ mode: "non-main", dockerAvailable: true });

    // May have other notes about images, but not the Docker unavailable warning
    const dockerUnavailableWarning = note.mock.calls.find(
      (call) =>
        typeof call[0] === "string" && call[0].toLowerCase().includes("docker not available"),
    );
    expect(dockerUnavailableWarning).toBeUndefined();
  });

  it("does not offer the default browser setup script for custom browser images", async () => {
    runExec
      .mockResolvedValueOnce({ stdout: "24.0.0", stderr: "" })
      .mockResolvedValueOnce({ stdout: "base image exists", stderr: "" })
      .mockRejectedValueOnce({ stderr: "No such image: registry.example.com/browser:custom" });

    await maybeRepairSandboxImages(
      {
        agents: {
          defaults: {
            sandbox: {
              mode: "all",
              browser: {
                enabled: true,
                image: "registry.example.com/browser:custom",
              },
            },
          },
        },
      },
      mockRuntime,
      mockPrompter,
    );

    expect(mockPrompter.confirmRuntimeRepair).not.toHaveBeenCalledWith(
      expect.objectContaining({
        message: "Build browser sandbox image now?",
      }),
    );
    expect(note).toHaveBeenCalledWith(
      "Sandbox browser image missing: registry.example.com/browser:custom. Build or pull it first.",
      "Sandbox",
    );
  });

  it("detects Docker unavailable as a structured sandbox image issue", async () => {
    runExec.mockRejectedValue(new Error("Docker not installed"));

    await expect(detectSandboxImageIssues(createSandboxConfig("non-main"))).resolves.toContainEqual(
      expect.objectContaining({
        kind: "docker-unavailable",
        path: "agents.defaults.sandbox.mode",
        message: expect.stringContaining("Docker is not available"),
      }),
    );
  });

  it("detects missing base and browser sandbox images", async () => {
    runExec
      .mockResolvedValueOnce({ stdout: "24.0.0", stderr: "" })
      .mockRejectedValueOnce({ stderr: "No such image: default-image" })
      .mockRejectedValueOnce({ stderr: "No such image: browser-image" });

    await expect(
      detectSandboxImageIssues({
        agents: {
          defaults: {
            sandbox: {
              mode: "all",
              browser: { enabled: true },
            },
          },
        },
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        kind: "missing-image",
        imageKind: "base",
        image: "default-image",
        path: "agents.defaults.sandbox.docker.image",
        buildScript: "scripts/sandbox-setup.sh",
      }),
      expect.objectContaining({
        kind: "missing-image",
        imageKind: "browser",
        image: "browser-image",
        path: "agents.defaults.sandbox.browser.image",
        buildScript: "scripts/sandbox-browser-setup.sh",
      }),
    ]);
  });

  it("leaves custom browser sandbox images operator-managed", async () => {
    runExec
      .mockResolvedValueOnce({ stdout: "24.0.0", stderr: "" })
      .mockResolvedValueOnce({ stdout: "base image exists", stderr: "" })
      .mockRejectedValueOnce({ stderr: "No such image: registry.example.com/browser:custom" });

    await expect(
      detectSandboxImageIssues({
        agents: {
          defaults: {
            sandbox: {
              mode: "all",
              browser: {
                enabled: true,
                image: "registry.example.com/browser:custom",
              },
            },
          },
        },
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        kind: "missing-image",
        imageKind: "browser",
        image: "registry.example.com/browser:custom",
        path: "agents.defaults.sandbox.browser.image",
        buildScript: undefined,
      }),
    ]);
  });

  it("routes structured sandbox repair guidance through repair notes", async () => {
    const repairNote = vi.fn();
    const prompter = {
      ...mockPrompter,
      note: repairNote,
    };
    runExec
      .mockResolvedValueOnce({ stdout: "24.0.0", stderr: "" })
      .mockRejectedValueOnce({ stderr: "No such image: registry.example.com/sandbox:custom" });

    const result = await repairSandboxImages({
      cfg: {
        agents: {
          defaults: {
            sandbox: {
              mode: "all",
              docker: {
                image: "registry.example.com/sandbox:custom",
              },
            },
          },
        },
      },
      runtime: mockRuntime,
      prompter,
      issues: [
        {
          kind: "missing-image",
          imageKind: "base",
          image: "registry.example.com/sandbox:custom",
          path: "agents.defaults.sandbox.docker.image",
          message: "Sandbox base image missing: registry.example.com/sandbox:custom.",
          fixHint: "Build or pull it first.",
        },
      ],
    });

    expect(note).not.toHaveBeenCalled();
    expect(repairNote).toHaveBeenCalledWith(
      "Sandbox base image missing: registry.example.com/sandbox:custom. Build or pull it first.",
      "Sandbox",
    );
    expect(result.changes).toEqual([
      "Checked sandbox base image registry.example.com/sandbox:custom.",
    ]);
  });
});

describe("maybeRepairSandboxRegistryFiles", () => {
  const mockPrompter = {
    shouldRepair: false,
  } as DoctorPrompter;

  beforeEach(() => {
    vi.clearAllMocks();
    inspectLegacySandboxRegistryFiles.mockResolvedValue([]);
    migrateLegacySandboxRegistryFiles.mockResolvedValue([]);
  });

  it("warns about legacy registry files without migrating outside doctor --fix", async () => {
    inspectLegacySandboxRegistryFiles.mockResolvedValue([
      {
        kind: "containers",
        registryPath: "/tmp/openclaw/sandbox/containers.json",
        shardedDir: "/tmp/openclaw/sandbox/containers",
        exists: true,
        valid: true,
        entries: 2,
      },
    ]);

    await maybeRepairSandboxRegistryFiles(mockPrompter);

    expect(migrateLegacySandboxRegistryFiles).not.toHaveBeenCalled();
    expect(note).toHaveBeenCalledWith(
      [
        "Legacy sandbox registry files detected.",
        "- containers: /tmp/openclaw/sandbox/containers.json (2 entries)",
        "Run openclaw doctor --fix to migrate them to sharded registry files.",
      ].join("\n"),
      "Sandbox",
    );
  });

  it("detects legacy registry files for structured lint", async () => {
    inspectLegacySandboxRegistryFiles.mockResolvedValue([
      {
        kind: "containers",
        registryPath: "/tmp/openclaw/sandbox/containers.json",
        shardedDir: "/tmp/openclaw/sandbox/containers",
        exists: true,
        valid: true,
        entries: 2,
      },
      {
        kind: "browsers",
        registryPath: "/tmp/openclaw/sandbox/browsers.json",
        shardedDir: "/tmp/openclaw/sandbox/browsers",
        exists: false,
        valid: true,
        entries: 0,
      },
    ]);

    await expect(detectSandboxRegistryFileIssues()).resolves.toEqual([
      expect.objectContaining({
        kind: "containers",
        registryPath: "/tmp/openclaw/sandbox/containers.json",
      }),
    ]);
  });

  it("migrates legacy registry files during doctor --fix", async () => {
    inspectLegacySandboxRegistryFiles.mockResolvedValue([
      {
        kind: "containers",
        registryPath: "/tmp/openclaw/sandbox/containers.json",
        shardedDir: "/tmp/openclaw/sandbox/containers",
        exists: true,
        valid: true,
        entries: 2,
      },
    ]);
    migrateLegacySandboxRegistryFiles.mockResolvedValue([
      {
        kind: "containers",
        registryPath: "/tmp/openclaw/sandbox/containers.json",
        shardedDir: "/tmp/openclaw/sandbox/containers",
        status: "migrated",
        entries: 2,
      },
    ]);

    await maybeRepairSandboxRegistryFiles({
      ...mockPrompter,
      shouldRepair: true,
    } as DoctorPrompter);

    expect(migrateLegacySandboxRegistryFiles).toHaveBeenCalledTimes(1);
    expect(note).toHaveBeenCalledWith(
      "- Migrated containers registry from /tmp/openclaw/sandbox/containers.json into 2 shards.",
      "Doctor changes",
    );
  });
});

describe("collectSandboxScopeWarnings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("collects ignored per-agent sandbox overrides under shared scope", () => {
    expect(
      collectSandboxScopeWarnings({
        agents: {
          defaults: {
            sandbox: {
              mode: "all",
              scope: "shared",
            },
          },
          list: [
            {
              id: "work",
              sandbox: {
                scope: "shared",
                docker: {
                  setupCommand: "echo setup",
                },
                browser: {
                  enabled: true,
                },
              },
            },
          ],
        },
      }),
    ).toContainEqual(
      expect.objectContaining({
        agentId: "work",
        path: "agents.list.work.sandbox",
        message: 'agents.list (id "work") sandbox docker/browser overrides ignored.',
      }),
    );
  });
});
