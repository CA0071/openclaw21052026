import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  getActiveDiagnosticsTimelineSpan,
  isDiagnosticsTimelineEnabled,
  measureDiagnosticsTimelineSpan,
  measureDiagnosticsTimelineSpanSync,
} from "../infra/diagnostics-timeline.js";

export type SecretsDiagnosticAttributes = Record<string, string | number | boolean | null>;

export type SecretsRuntimePrepareDiagnostics = {
  envMs: number;
  cloneMs: number;
  authStoreLoadMs: number;
  fastPathCheckMs: number;
  importRuntimePrepareMs: number;
  loadablePluginOriginsMs: number;
  collectConfigAssignmentsMs: number;
  collectAuthStoreAssignmentsMs: number;
  resolveSecretRefsMs: number;
  applyAssignmentsMs: number;
  resolveWebToolsMs: number;
  totalMs: number;
  candidateAgentDirCount: number;
  authStoreCount: number;
  assignmentCount: number;
  warningCount: number;
  hasWebTools: boolean;
  webSearchProviderSource: string;
  webFetchProviderSource: string;
  webSearchProviderCount: number;
  webFetchProviderCount: number;
  webDiagnosticCount: number;
};

export type SecretsRuntimeDiagnostics = {
  prepare: SecretsRuntimePrepareDiagnostics;
};

type MeasureSecretsSpanOptions<T> = {
  name: string;
  config?: OpenClawConfig;
  env?: NodeJS.ProcessEnv;
  phase?: string;
  attributes?: SecretsDiagnosticAttributes;
  successAttributes?: (result: T, durationMs: number) => SecretsDiagnosticAttributes | undefined;
  errorAttributes?: (error: unknown, durationMs: number) => SecretsDiagnosticAttributes | undefined;
  onDuration?: (durationMs: number) => void;
};

function roundDurationMs(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.round(Math.max(0, value) * 1000) / 1000;
}

export function hashSecretsDiagnosticLabel(namespace: string, label: string): string {
  return createHash("sha256").update(`${namespace}\0${label}`, "utf8").digest("hex").slice(0, 16);
}

export function createEmptySecretsRuntimeDiagnostics(): SecretsRuntimeDiagnostics {
  return {
    prepare: {
      envMs: 0,
      cloneMs: 0,
      authStoreLoadMs: 0,
      fastPathCheckMs: 0,
      importRuntimePrepareMs: 0,
      loadablePluginOriginsMs: 0,
      collectConfigAssignmentsMs: 0,
      collectAuthStoreAssignmentsMs: 0,
      resolveSecretRefsMs: 0,
      applyAssignmentsMs: 0,
      resolveWebToolsMs: 0,
      totalMs: 0,
      candidateAgentDirCount: 0,
      authStoreCount: 0,
      assignmentCount: 0,
      warningCount: 0,
      hasWebTools: false,
      webSearchProviderSource: "none",
      webFetchProviderSource: "none",
      webSearchProviderCount: 0,
      webFetchProviderCount: 0,
      webDiagnosticCount: 0,
    },
  };
}

export async function measureSecretsDiagnosticsSpan<T>(
  options: MeasureSecretsSpanOptions<T>,
  run: () => Promise<T> | T,
): Promise<T> {
  const env = options.env ?? process.env;
  const startedAt = performance.now();
  const timelineEnabled = isDiagnosticsTimelineEnabled({ config: options.config, env });
  const activeSpan = timelineEnabled ? getActiveDiagnosticsTimelineSpan() : undefined;
  const phase = options.phase ?? activeSpan?.phase;
  try {
    const result = await (timelineEnabled
      ? measureDiagnosticsTimelineSpan(options.name, run, {
          config: options.config,
          env,
          phase,
          attributes: options.attributes,
          omitErrorMessage: true,
          successAttributes: (spanResult, spanDurationMs) => {
            const roundedDurationMs = roundDurationMs(spanDurationMs);
            options.onDuration?.(roundedDurationMs);
            return options.successAttributes?.(spanResult, roundedDurationMs);
          },
          errorAttributes: (error, spanDurationMs) => {
            const roundedDurationMs = roundDurationMs(spanDurationMs);
            options.onDuration?.(roundedDurationMs);
            return options.errorAttributes?.(error, roundedDurationMs);
          },
        })
      : run());
    const durationMs = roundDurationMs(performance.now() - startedAt);
    if (!timelineEnabled) {
      options.onDuration?.(durationMs);
      options.successAttributes?.(result, durationMs);
    }
    return result;
  } catch (error) {
    const durationMs = roundDurationMs(performance.now() - startedAt);
    if (!timelineEnabled) {
      options.onDuration?.(durationMs);
      options.errorAttributes?.(error, durationMs);
    }
    throw error;
  }
}

export function measureSecretsDiagnosticsSpanSync<T>(
  options: MeasureSecretsSpanOptions<T>,
  run: () => T,
): T {
  const env = options.env ?? process.env;
  const startedAt = performance.now();
  const timelineEnabled = isDiagnosticsTimelineEnabled({ config: options.config, env });
  const activeSpan = timelineEnabled ? getActiveDiagnosticsTimelineSpan() : undefined;
  const phase = options.phase ?? activeSpan?.phase;
  try {
    const result = timelineEnabled
      ? measureDiagnosticsTimelineSpanSync(options.name, run, {
          config: options.config,
          env,
          phase,
          attributes: options.attributes,
          omitErrorMessage: true,
          successAttributes: (spanResult, spanDurationMs) => {
            const roundedDurationMs = roundDurationMs(spanDurationMs);
            options.onDuration?.(roundedDurationMs);
            return options.successAttributes?.(spanResult, roundedDurationMs);
          },
          errorAttributes: (error, spanDurationMs) => {
            const roundedDurationMs = roundDurationMs(spanDurationMs);
            options.onDuration?.(roundedDurationMs);
            return options.errorAttributes?.(error, roundedDurationMs);
          },
        })
      : run();
    const durationMs = roundDurationMs(performance.now() - startedAt);
    if (!timelineEnabled) {
      options.onDuration?.(durationMs);
      options.successAttributes?.(result, durationMs);
    }
    return result;
  } catch (error) {
    const durationMs = roundDurationMs(performance.now() - startedAt);
    if (!timelineEnabled) {
      options.onDuration?.(durationMs);
      options.errorAttributes?.(error, durationMs);
    }
    throw error;
  }
}
