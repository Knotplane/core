const whole = (value, name, minimum, maximum, fallback) => {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum)
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  return parsed;
};

/** Parses the deliberately bounded benchmark controls. */
export function benchmarkConfig(environment = process.env) {
  const durationSeconds = whole(environment.KNOTPLANE_BENCHMARK_DURATION_SECONDS, "KNOTPLANE_BENCHMARK_DURATION_SECONDS", 0, 86_400, 0);
  const iterations = whole(environment.KNOTPLANE_BENCHMARK_ITERATIONS, "KNOTPLANE_BENCHMARK_ITERATIONS", 1, 1_000, 1);
  const intervalSeconds = whole(environment.KNOTPLANE_BENCHMARK_INTERVAL_SECONDS, "KNOTPLANE_BENCHMARK_INTERVAL_SECONDS", 5, 3_600, 30);
  if (durationSeconds > 0 && durationSeconds < intervalSeconds)
    throw new Error("KNOTPLANE_BENCHMARK_DURATION_SECONDS must be at least KNOTPLANE_BENCHMARK_INTERVAL_SECONDS");
  return { durationSeconds, iterations, intervalSeconds };
}

export function percentile(values, fraction) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const ordered = [...values].sort((left, right) => left - right);
  const index = Math.min(ordered.length - 1, Math.max(0, Math.ceil(ordered.length * fraction) - 1));
  return ordered[index];
}

export function summarizeMeasurements(samples) {
  const result = {};
  for (const [name, values] of Object.entries(samples)) {
    const valid = values.filter((value) => Number.isFinite(value) && value >= 0);
    result[name] = {
      count: valid.length,
      p50Ms: percentile(valid, 0.5),
      p95Ms: percentile(valid, 0.95),
      maxMs: valid.length ? Math.max(...valid) : null,
    };
  }
  return result;
}

export function hasDedicatedBenchmarkTarget({ enabled, composeProject, controlUrl, passwordPath }) {
  return enabled === "1" && /^knotplane-e2e-[a-z0-9_-]+$/.test(composeProject) && /^(?:127\.0\.0\.1|localhost|::1)$/.test(controlUrl.hostname) && Boolean(passwordPath);
}

export function validBenchmarkInstanceId(value) {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

export function hasExpectedControlInstanceId(expected, observed) {
  return validBenchmarkInstanceId(expected) && expected === observed;
}

/** Confirms that one running Control container owns the requested loopback port. */
export function hasMatchingControlBinding({ controlUrl, controlContainerIds, ports }) {
  if (!controlUrl || controlUrl.protocol !== "http:" || !controlUrl.port || !Array.isArray(controlContainerIds) || controlContainerIds.length !== 1 || !Array.isArray(ports)) return false;
  return ports.filter((item) => item && item.HostPort === controlUrl.port && /^(?:127\.0\.0\.1|::1)$/.test(item.HostIp ?? "")).length === 1;
}

export function hasRequiredRunningServices(containers) {
  if (!Array.isArray(containers)) return false;
  return ["control", "agent", "ingress"].every((service) =>
    containers.filter((item) => item?.Service === service && String(item.State).toLowerCase() === "running").length === 1,
  );
}

export function terminalBenchmarkFailure(classification) {
  const error = new Error("terminal benchmark state");
  error.benchmarkFailureClass = classification;
  error.benchmarkTerminal = true;
  return error;
}

export function isTerminalBenchmarkFailure(error) {
  return Boolean(error && typeof error === "object" && error.benchmarkTerminal === true);
}

export function benchmarkFailure(stage, error) {
  const failure = error instanceof Error ? error : new Error("benchmark operation failed");
  if (!failure.benchmarkStage) failure.benchmarkStage = stage;
  if (!failure.benchmarkFailureClass) failure.benchmarkFailureClass = classifyBenchmarkFailure(error);
  return failure;
}

export function classifyBenchmarkFailure(error) {
  if (error && typeof error === "object" && typeof error.benchmarkFailureClass === "string") return error.benchmarkFailureClass;
  if (error instanceof Error && /timed out|abort/i.test(error.message)) return "timeout";
  if (error instanceof Error && error.name === "AssertionError") return "assertion";
  if (error instanceof Error && error.name === "TypeError") return "transport";
  return "operation";
}

/** Applies a deadline to a fetch, including callers that use a custom fetch implementation. */
export async function fetchWithDeadline(fetchImpl, url, options, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal, redirect: "error" });
  } catch (error) {
    if (signal.aborted) throw new Error(`HTTP request timed out after ${timeoutMs}ms`);
    throw error;
  }
}
