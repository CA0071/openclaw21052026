import { loggingState } from "../logging/state.js";

export function hasJsonOutputFlag(argv: readonly string[]): boolean {
  for (const arg of argv) {
    if (arg === "--") {
      return false;
    }
    if (arg === "--json" || arg.startsWith("--json=")) {
      return true;
    }
  }
  return false;
}

export async function withJsonDiagnosticsRoutedToStderr<T>(
  argv: readonly string[],
  fn: () => Promise<T>,
): Promise<T> {
  if (!hasJsonOutputFlag(argv)) {
    return await fn();
  }

  const previousForceStderr = loggingState.forceConsoleToStderr;
  loggingState.forceConsoleToStderr = true;
  try {
    return await fn();
  } finally {
    loggingState.forceConsoleToStderr = previousForceStderr;
  }
}
