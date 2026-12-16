# AI Gateway and Vector Search

`ai-gateway` provides named, Group-scoped OpenAI-compatible bindings. A binding
stores its provider credential in the Knotplane vault and only exposes its
endpoint, model, region, limits, and accounting metadata. Supported provider
origins are OpenAI and an Azure OpenAI deployment. The allowlist is intentional
because a user-supplied provider URL would make the Control Plane an SSRF
client.

`configure` creates a binding. It accepts `inputMicroUsdPerToken` and
`outputMicroUsdPerToken`, whose defaults are 100 and 300. The displayed rates
are part of the configured policy rather than an inferred model price.
`setModel` changes its model without changing the Binding name. `invoke` accepts
an optional idempotency key and reserves its maximum output budget in SQLite
before contacting the provider. Pending reservations count toward the budget and
stale ones become failed after ten minutes. Requests also use a per-binding
rolling one-minute limit. Each provider attempt has its own durable budget
reservation before it starts. Input is conservatively estimated as JSON bytes
divided by four, and output uses `maxOutputTokens`. A timeout or result-unknown
attempt remains charged. Retry attempts reuse one provider idempotency key and
are individually rate limited. Provider-reported cost is retained even if it
exceeds the reservation, and future calls stop because the higher charge
contributes to the budget. Provider invoices can still differ when configured
prices become stale. Prompt data and credentials never enter audit records.
Output is returned to the caller and is stored only when `storeResponses` was
enabled during configuration. Replaying an idempotency key requires that
setting. This prevents a completed request from silently invoking a provider a
second time without a new budget reservation.

Usage is accounting metadata in micro-USD. It is a policy cap, not an invoice.
Exact provider billing, retention, and residency remain provider-specific and
are shown by the configured `region` field. No provider request is made during
configuration.

`vectors` provides a bounded exact cosine search index in Control SQLite.
Indexes are scoped to one Environment and Resource Group. Each index has a fixed
dimension, vector-count quota, byte quota, namespaces, and shallow metadata
equality filters. Values are stored as Float32 binary data. `delete` with `keys`
removes vectors from a namespace. `delete` without `keys` removes the
owner-managed index. Query and mutation cannot cross a Group or Environment
boundary. This is suited to small single-host indexes. Large approximate search
and external vector providers belong to a later provider adapter.

Both domains create Group-owned membership entries, audit metadata-only actions,
and are removed with their Group. Bindings and capability dispatch should permit
only the specific actions granted to a service.
