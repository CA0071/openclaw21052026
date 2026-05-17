import { resolveAgentWorkspaceDir, resolveDefaultAgentId } from "../agents/agent-scope-config.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  loadAuthProfileStoreForSecretsRuntime,
  loadAuthProfileStoreWithoutExternalProfiles,
} from "../agents/auth-profiles.js";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginOrigin } from "../plugins/plugin-origin.types.js";
import { resolveUserPath } from "../utils.js";
import {
  createEmptySecretsRuntimeDiagnostics,
  measureSecretsDiagnosticsSpan,
  measureSecretsDiagnosticsSpanSync,
  type SecretsDiagnosticAttributes,
  type SecretsRuntimeDiagnostics,
  type SecretsRuntimePrepareDiagnostics,
} from "./runtime-diagnostics.js";
import { type SecretResolverWarning } from "./runtime-shared.js";
import {
  canUseSecretsRuntimeFastPath,
  collectCandidateAgentDirs,
  createEmptyRuntimeWebToolsMetadata,
  hasRuntimeWebToolConfigSurface,
  mergeSecretsRuntimeEnv,
  resolveRefreshAgentDirs,
} from "./runtime-fast-path.js";
import {
  activateSecretsRuntimeSnapshotState,
  clearSecretsRuntimeSnapshot as clearSecretsRuntimeSnapshotState,
  getActiveSecretsRuntimeEnv as getActiveSecretsRuntimeEnvState,
  getActiveSecretsRuntimeRefreshContext,
  getActiveSecretsRuntimeSnapshot as getActiveSecretsRuntimeSnapshotState,
  getLiveSecretsRuntimeAuthStores,
  getPreparedSecretsRuntimeSnapshotRefreshContext,
  registerSecretsRuntimeStateClearHook,
  setPreparedSecretsRuntimeSnapshotRefreshContext,
  type PreparedSecretsRuntimeSnapshot,
  type SecretsRuntimeRefreshContext,
} from "./runtime-state.js";
import { getActiveRuntimeWebToolsMetadata as getActiveRuntimeWebToolsMetadataFromState } from "./runtime-web-tools-state.js";
import type { RuntimeWebToolsMetadata } from "./runtime-web-tools.types.js";

export type { SecretResolverWarning } from "./runtime-shared.js";
export type { PreparedSecretsRuntimeSnapshot } from "./runtime-state.js";
export { createEmptySecretsRuntimeDiagnostics };
export type { SecretsRuntimeDiagnostics, SecretsRuntimePrepareDiagnostics };

registerSecretsRuntimeStateClearHook(clearRuntimeAuthProfileStoreSnapshots);

let runtimeManifestPromise: Promise<typeof import("./runtime-manifest.runtime.js")> | null = null;
let runtimePreparePromise: Promise<typeof import("./runtime-prepare.runtime.js")> | null = null;

function loadRuntimeManifestHelpers() {
  runtimeManifestPromise ??= import("./runtime-manifest.runtime.js");
  return runtimeManifestPromise;
}

function loadRuntimePrepareHelpers() {
  runtimePreparePromise ??= import("./runtime-prepare.runtime.js");
  return runtimePreparePromise;
}

async function resolveLoadablePluginOrigins(params: {
  config: OpenClawConfig;
  env: NodeJS.ProcessEnv;
}): Promise<ReadonlyMap<string, PluginOrigin>> {
  const workspaceDir = resolveAgentWorkspaceDir(
    params.config,
    resolveDefaultAgentId(params.config),
  );
  const { listPluginOriginsFromMetadataSnapshot, loadPluginMetadataSnapshot } =
    await loadRuntimeManifestHelpers();
  const snapshot = loadPluginMetadataSnapshot({
    config: params.config,
    workspaceDir,
    env: params.env,
  });
  return listPluginOriginsFromMetadataSnapshot(snapshot);
}

function hasConfiguredPluginEntries(config: OpenClawConfig): boolean {
  const entries = config.plugins?.entries;
  return (
    !!entries &&
    typeof entries === "object" &&
    !Array.isArray(entries) &&
    Object.keys(entries).length > 0
  );
}

function hasConfiguredChannelEntries(config: OpenClawConfig): boolean {
  const channels = config.channels;
  return (
    !!channels &&
    typeof channels === "object" &&
    !Array.isArray(channels) &&
    Object.keys(channels).some((channelId) => channelId !== "defaults")
  );
}

function addPrepareDuration(
  diagnostics: SecretsRuntimeDiagnostics,
  key: keyof Pick<
    SecretsRuntimePrepareDiagnostics,
    | "envMs"
    | "cloneMs"
    | "authStoreLoadMs"
    | "fastPathCheckMs"
    | "importRuntimePrepareMs"
    | "loadablePluginOriginsMs"
    | "collectConfigAssignmentsMs"
    | "collectAuthStoreAssignmentsMs"
    | "resolveSecretRefsMs"
    | "applyAssignmentsMs"
    | "resolveWebToolsMs"
  >,
  durationMs: number,
): void {
  diagnostics.prepare[key] += durationMs;
}

function updatePrepareDiagnosticsFromSnapshot(snapshot: PreparedSecretsRuntimeSnapshot): void {
  const prepare = snapshot.diagnostics.prepare;
  prepare.authStoreCount = snapshot.authStores.length;
  prepare.warningCount = snapshot.warnings.length;
  prepare.webSearchProviderSource = snapshot.webTools.search.providerSource;
  prepare.webFetchProviderSource = snapshot.webTools.fetch.providerSource;
  prepare.webSearchProviderCount = snapshot.webTools.search.providerCount ?? 0;
  prepare.webFetchProviderCount = snapshot.webTools.fetch.providerCount ?? 0;
  prepare.webDiagnosticCount =
    snapshot.webTools.diagnostics.length +
    snapshot.webTools.search.diagnostics.length +
    snapshot.webTools.fetch.diagnostics.length;
  prepare.hasWebTools =
    prepare.webSearchProviderSource !== "none" ||
    prepare.webFetchProviderSource !== "none" ||
    prepare.webDiagnosticCount > 0;
}

function prepareDiagnosticsAttributes(
  diagnostics: SecretsRuntimeDiagnostics,
): SecretsDiagnosticAttributes {
  const prepare = diagnostics.prepare;
  return {
    candidateAgentDirCount: prepare.candidateAgentDirCount,
    authStoreCount: prepare.authStoreCount,
    assignmentCount: prepare.assignmentCount,
    warningCount: prepare.warningCount,
    hasWebTools: prepare.hasWebTools,
    webSearchProviderSource: prepare.webSearchProviderSource,
    webFetchProviderSource: prepare.webFetchProviderSource,
    webSearchProviderCount: prepare.webSearchProviderCount,
    webFetchProviderCount: prepare.webFetchProviderCount,
    webDiagnosticCount: prepare.webDiagnosticCount,
  };
}
export async function prepareSecretsRuntimeSnapshot(params: {
  config: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  agentDirs?: string[];
  includeAuthStoreRefs?: boolean;
  loadAuthStore?: (agentDir?: string) => AuthProfileStore;
  /** Test override for discovered loadable plugins and their origins. */
  loadablePluginOrigins?: ReadonlyMap<string, PluginOrigin>;
}): Promise<PreparedSecretsRuntimeSnapshot> {
  const diagnostics = createEmptySecretsRuntimeDiagnostics();
  return await measureSecretsDiagnosticsSpan(
    {
      name: "secrets.prepare.total",
      config: params.config,
      env: params.env,
      successAttributes: (snapshot, durationMs) => {
        snapshot.diagnostics.prepare.totalMs = durationMs;
        updatePrepareDiagnosticsFromSnapshot(snapshot);
        return prepareDiagnosticsAttributes(snapshot.diagnostics);
      },
    },
    async () => {
      const runtimeEnv = measureSecretsDiagnosticsSpanSync(
        {
          name: "secrets.prepare.env",
          config: params.config,
          env: params.env,
          onDuration: (durationMs) => addPrepareDuration(diagnostics, "envMs", durationMs),
        },
        () => mergeSecretsRuntimeEnv(params.env),
      );
      const [sourceConfig, resolvedConfig] = measureSecretsDiagnosticsSpanSync(
        {
          name: "secrets.prepare.clone",
          config: params.config,
          env: runtimeEnv,
          onDuration: (durationMs) => addPrepareDuration(diagnostics, "cloneMs", durationMs),
        },
        () => [structuredClone(params.config), structuredClone(params.config)] as const,
      );
      const includeAuthStoreRefs = params.includeAuthStoreRefs ?? true;
      let authStores: Array<{ agentDir: string; store: AuthProfileStore }> = [];
      const fastPathLoadAuthStore =
        params.loadAuthStore ?? loadAuthProfileStoreWithoutExternalProfiles;
      const candidateDirs = params.agentDirs?.length
        ? [...new Set(params.agentDirs.map((entry) => resolveUserPath(entry, runtimeEnv)))]
        : collectCandidateAgentDirs(resolvedConfig, runtimeEnv);
      diagnostics.prepare.candidateAgentDirCount = candidateDirs.length;
      if (includeAuthStoreRefs) {
        authStores = measureSecretsDiagnosticsSpanSync(
          {
            name: "secrets.prepare.authStoreLoad",
            config: sourceConfig,
            env: runtimeEnv,
            attributes: {
              candidateAgentDirCount: candidateDirs.length,
              loader: params.loadAuthStore ? "caller" : "withoutExternalProfiles",
            },
            onDuration: (durationMs) =>
              addPrepareDuration(diagnostics, "authStoreLoadMs", durationMs),
            successAttributes: (stores) => ({ authStoreCount: stores.length }),
          },
          () =>
            candidateDirs.map((agentDir) => ({
              agentDir,
              store: structuredClone(fastPathLoadAuthStore(agentDir)),
            })),
        );
        diagnostics.prepare.authStoreCount = authStores.length;
      }
      const useFastPath = measureSecretsDiagnosticsSpanSync(
        {
          name: "secrets.prepare.fastPathCheck",
          config: sourceConfig,
          env: runtimeEnv,
          attributes: {
            candidateAgentDirCount: candidateDirs.length,
            authStoreCount: authStores.length,
            hasWebTools: hasRuntimeWebToolConfigSurface(sourceConfig),
          },
          onDuration: (durationMs) =>
            addPrepareDuration(diagnostics, "fastPathCheckMs", durationMs),
          successAttributes: (enabled) => ({ enabled }),
        },
        () => canUseSecretsRuntimeFastPath({ sourceConfig, authStores }),
      );
      if (useFastPath) {
        const snapshot = {
          sourceConfig,
          config: resolvedConfig,
          authStores,
          warnings: [],
          webTools: createEmptyRuntimeWebToolsMetadata(),
          diagnostics,
        };
        updatePrepareDiagnosticsFromSnapshot(snapshot);
        setPreparedSecretsRuntimeSnapshotRefreshContext(snapshot, {
          env: runtimeEnv,
          explicitAgentDirs: params.agentDirs?.length ? [...candidateDirs] : null,
          includeAuthStoreRefs,
          loadAuthStore: fastPathLoadAuthStore,
          loadablePluginOrigins: params.loadablePluginOrigins ?? new Map<string, PluginOrigin>(),
        });
        return snapshot;
      }

      const {
        applyResolvedAssignments,
        collectAuthStoreAssignments,
        collectConfigAssignments,
        createResolverContext,
        resolveRuntimeWebTools,
        resolveSecretRefValues,
      } = await measureSecretsDiagnosticsSpan(
        {
          name: "secrets.prepare.importRuntimePrepare",
          config: sourceConfig,
          env: runtimeEnv,
          onDuration: (durationMs) =>
            addPrepareDuration(diagnostics, "importRuntimePrepareMs", durationMs),
        },
        () => loadRuntimePrepareHelpers(),
      );
      const needsLoadablePluginOrigins =
        hasConfiguredPluginEntries(sourceConfig) || hasConfiguredChannelEntries(sourceConfig);
      const loadablePluginOrigins =
        params.loadablePluginOrigins ??
        (needsLoadablePluginOrigins
          ? await measureSecretsDiagnosticsSpan(
              {
                name: "secrets.prepare.loadablePluginOrigins",
                config: sourceConfig,
                env: runtimeEnv,
                attributes: { needsLoadablePluginOrigins },
                onDuration: (durationMs) =>
                  addPrepareDuration(diagnostics, "loadablePluginOriginsMs", durationMs),
                successAttributes: (origins) => ({ pluginOriginCount: origins.size }),
              },
              () => resolveLoadablePluginOrigins({ config: sourceConfig, env: runtimeEnv }),
            )
          : new Map<string, PluginOrigin>());
      const context = createResolverContext({
        sourceConfig,
        env: runtimeEnv,
      });

      measureSecretsDiagnosticsSpanSync(
        {
          name: "secrets.prepare.collectConfigAssignments",
          config: sourceConfig,
          env: runtimeEnv,
          attributes: { pluginOriginCount: loadablePluginOrigins.size },
          onDuration: (durationMs) =>
            addPrepareDuration(diagnostics, "collectConfigAssignmentsMs", durationMs),
          successAttributes: () => ({ assignmentCount: context.assignments.length }),
        },
        () =>
          collectConfigAssignments({
            config: resolvedConfig,
            context,
            loadablePluginOrigins,
          }),
      );

      if (includeAuthStoreRefs) {
        const loadAuthStore = params.loadAuthStore ?? loadAuthProfileStoreForSecretsRuntime;
        if (!params.loadAuthStore) {
          authStores = measureSecretsDiagnosticsSpanSync(
            {
              name: "secrets.prepare.authStoreLoad",
              config: sourceConfig,
              env: runtimeEnv,
              attributes: {
                candidateAgentDirCount: candidateDirs.length,
                loader: "secretsRuntime",
              },
              onDuration: (durationMs) =>
                addPrepareDuration(diagnostics, "authStoreLoadMs", durationMs),
              successAttributes: (stores) => ({ authStoreCount: stores.length }),
            },
            () =>
              candidateDirs.map((agentDir) => ({
                agentDir,
                store: structuredClone(loadAuthStore(agentDir)),
              })),
          );
          diagnostics.prepare.authStoreCount = authStores.length;
        }
        measureSecretsDiagnosticsSpanSync(
          {
            name: "secrets.prepare.collectAuthStoreAssignments",
            config: sourceConfig,
            env: runtimeEnv,
            attributes: { authStoreCount: authStores.length },
            onDuration: (durationMs) =>
              addPrepareDuration(diagnostics, "collectAuthStoreAssignmentsMs", durationMs),
            successAttributes: () => ({ assignmentCount: context.assignments.length }),
          },
          () => {
            for (const entry of authStores) {
              collectAuthStoreAssignments({
                store: entry.store,
                context,
                agentDir: entry.agentDir,
              });
            }
          },
        );
      }
      diagnostics.prepare.assignmentCount = context.assignments.length;

      if (context.assignments.length > 0) {
        const refs = context.assignments.map((assignment) => assignment.ref);
        const resolved = await measureSecretsDiagnosticsSpan(
          {
            name: "secrets.prepare.resolveSecretRefs",
            config: sourceConfig,
            env: runtimeEnv,
            attributes: { assignmentCount: refs.length },
            onDuration: (durationMs) =>
              addPrepareDuration(diagnostics, "resolveSecretRefsMs", durationMs),
          },
          () =>
            resolveSecretRefValues(refs, {
              config: sourceConfig,
              env: context.env,
              cache: context.cache,
            }),
        );
        measureSecretsDiagnosticsSpanSync(
          {
            name: "secrets.prepare.applyAssignments",
            config: sourceConfig,
            env: runtimeEnv,
            attributes: { assignmentCount: context.assignments.length },
            onDuration: (durationMs) =>
              addPrepareDuration(diagnostics, "applyAssignmentsMs", durationMs),
          },
          () =>
            applyResolvedAssignments({
              assignments: context.assignments,
              resolved,
            }),
        );
      }

      const webTools = await measureSecretsDiagnosticsSpan(
        {
          name: "secrets.prepare.resolveWebTools",
          config: sourceConfig,
          env: runtimeEnv,
          attributes: { hasWebTools: hasRuntimeWebToolConfigSurface(sourceConfig) },
          onDuration: (durationMs) =>
            addPrepareDuration(diagnostics, "resolveWebToolsMs", durationMs),
          successAttributes: (metadata) => ({
            webSearchProviderSource: metadata.search.providerSource,
            webFetchProviderSource: metadata.fetch.providerSource,
            webSearchProviderCount: metadata.search.providerCount ?? 0,
            webFetchProviderCount: metadata.fetch.providerCount ?? 0,
            webDiagnosticCount:
              metadata.diagnostics.length +
              metadata.search.diagnostics.length +
              metadata.fetch.diagnostics.length,
          }),
        },
        () =>
          resolveRuntimeWebTools({
            sourceConfig,
            resolvedConfig,
            context,
          }),
      );

      const snapshot = {
        sourceConfig,
        config: resolvedConfig,
        authStores,
        warnings: context.warnings,
        webTools,
        diagnostics,
      };
      updatePrepareDiagnosticsFromSnapshot(snapshot);
      setPreparedSecretsRuntimeSnapshotRefreshContext(snapshot, {
        env: runtimeEnv,
        explicitAgentDirs: params.agentDirs?.length ? [...candidateDirs] : null,
        includeAuthStoreRefs,
        loadAuthStore: params.loadAuthStore ?? loadAuthProfileStoreForSecretsRuntime,
        loadablePluginOrigins,
      });
      return snapshot;
    },
  );
}

export function activateSecretsRuntimeSnapshot(snapshot: PreparedSecretsRuntimeSnapshot): void {
  const refreshContext =
    getPreparedSecretsRuntimeSnapshotRefreshContext(snapshot) ??
    getActiveSecretsRuntimeRefreshContext() ??
    ({
      env: { ...process.env } as Record<string, string | undefined>,
      explicitAgentDirs: null,
      includeAuthStoreRefs: snapshot.authStores.length > 0,
      loadAuthStore: loadAuthProfileStoreForSecretsRuntime,
      loadablePluginOrigins: new Map<string, PluginOrigin>(),
    } satisfies SecretsRuntimeRefreshContext);
  activateSecretsRuntimeSnapshotState({
    snapshot,
    refreshContext,
    refreshHandler: {
      refresh: async ({ sourceConfig, includeAuthStoreRefs }) => {
        const activeRefreshContext = getActiveSecretsRuntimeRefreshContext();
        const activeSnapshot = getActiveSecretsRuntimeSnapshotState();
        if (!activeSnapshot || !activeRefreshContext) {
          return false;
        }
        const oneShotSkipAuthStoreRefs =
          includeAuthStoreRefs === false && activeRefreshContext.includeAuthStoreRefs;
        const refreshed = await prepareSecretsRuntimeSnapshot({
          config: sourceConfig,
          env: activeRefreshContext.env,
          agentDirs: resolveRefreshAgentDirs(sourceConfig, activeRefreshContext),
          includeAuthStoreRefs: includeAuthStoreRefs ?? activeRefreshContext.includeAuthStoreRefs,
          loadablePluginOrigins: activeRefreshContext.loadablePluginOrigins,
          ...(activeRefreshContext.loadAuthStore
            ? { loadAuthStore: activeRefreshContext.loadAuthStore }
            : {}),
        });
        if (oneShotSkipAuthStoreRefs) {
          refreshed.authStores = getLiveSecretsRuntimeAuthStores();
          setPreparedSecretsRuntimeSnapshotRefreshContext(refreshed, activeRefreshContext);
        }
        activateSecretsRuntimeSnapshot(refreshed);
        return true;
      },
    },
  });
}

export async function refreshActiveSecretsRuntimeSnapshot(): Promise<boolean> {
  const activeSnapshot = getActiveSecretsRuntimeSnapshotState();
  const activeRefreshContext = getActiveSecretsRuntimeRefreshContext();
  if (!activeSnapshot || !activeRefreshContext) {
    return false;
  }
  const refreshed = await prepareSecretsRuntimeSnapshot({
    config: activeSnapshot.sourceConfig,
    env: activeRefreshContext.env,
    agentDirs: resolveRefreshAgentDirs(activeSnapshot.sourceConfig, activeRefreshContext),
    includeAuthStoreRefs: activeRefreshContext.includeAuthStoreRefs,
    loadablePluginOrigins: activeRefreshContext.loadablePluginOrigins,
    ...(activeRefreshContext.loadAuthStore
      ? { loadAuthStore: activeRefreshContext.loadAuthStore }
      : {}),
  });
  activateSecretsRuntimeSnapshot(refreshed);
  return true;
}

export function getActiveSecretsRuntimeSnapshot(): PreparedSecretsRuntimeSnapshot | null {
  return getActiveSecretsRuntimeSnapshotState();
}

export function getActiveSecretsRuntimeEnv(): NodeJS.ProcessEnv {
  return getActiveSecretsRuntimeEnvState();
}

export function getActiveRuntimeWebToolsMetadata(): RuntimeWebToolsMetadata | null {
  return getActiveRuntimeWebToolsMetadataFromState();
}

export function clearSecretsRuntimeSnapshot(): void {
  clearSecretsRuntimeSnapshotState();
}
