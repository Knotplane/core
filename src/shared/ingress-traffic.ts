/** Aggregated public ingress traffic. It intentionally contains no request values. */
export interface IngressTrafficRow {
  serviceId: string;
  minute: number;
  requests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  responses403: number;
  responses429: number;
  bytes: number;
  durationMs: number;
}

export interface IngressTrafficBatch {
  /** Exclusive end of the query window, selected by the Agent. */
  until: number;
  /** Some source data could not be read within the bounded collection limits. */
  truncated: boolean;
  rows: IngressTrafficRow[];
}
