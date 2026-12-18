export const deployDiagnosticLimit = 8_192;
export type DeployDiagnostic = { stage: "pre-deploy" | "startup"; logs: string };

export class DeployFailure extends Error {
  readonly diagnostic: DeployDiagnostic;

  constructor(message: string, diagnostic: DeployDiagnostic) {
    super(message);
    this.name = "DeployFailure";
    this.diagnostic = diagnostic;
  }
}

export function parseDeployDiagnostic(value: unknown): DeployDiagnostic | undefined {
  if (!value || typeof value !== "object") return;
  const { stage, logs } = value as Partial<DeployDiagnostic>;
  if ((stage === "pre-deploy" || stage === "startup") &&
      typeof logs === "string" && logs.length > 0 && logs.length <= deployDiagnosticLimit) {
    return { stage, logs };
  }
}

export function redactDeployLogs(logs: string, values: string[]): string {
  const literals = [...new Set(values.filter(Boolean))]
    .sort((a, b) => b.length - a.length)
    .map((value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (literals.length) logs = logs.replace(new RegExp(literals.join("|"), "g"), "[REDACTED]");
  return logs
    .replace(/\b(authorization|set-cookie|cookie|x-api-key)\s*[:=][^\r\n]*/gi, "$1=[REDACTED]")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .slice(-deployDiagnosticLimit);
}
