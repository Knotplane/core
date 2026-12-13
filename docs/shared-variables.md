# Shared variables

Project and Environment variables provide encrypted runtime defaults. A service
revision resolves them in this order: Project, Environment, then that service's
own variables. The resolved result is encrypted and frozen into the revision.

`GET /api/v1/projects/:id/variables` and `GET /api/v1/environments/:id/variables`
return only variable names and an opaque version. Updates use `POST` with a
matching version, a `set` object, and an `unset` list. Values never appear in
state or metadata responses.

```json
{"version":"opaque-version","set":{"LOG_LEVEL":"info"},"unset":["OLD_KEY"]}
```

An edit has no immediate service side effect. It is incorporated at the next
service deploy or redeploy. Existing revisions, including rollback targets,
retain their encrypted values. A pending Change becomes stale when its target
scope defaults change and must be planned again before approval or apply.

Preview Environments do not inherit Project variables or their source
Environment variables. A preview may use variables explicitly saved on that
preview Environment and its own service values. Sync and preview creation do
not copy shared variable values.

Names follow the normal upper-case runtime variable rules. Platform-reserved
`KNOTPLANE_BINDINGS` and `KNOTPLANE_RPC` names are rejected. A service binding,
link, or RPC configuration still validates the final resolved values, so a
default cannot silently collide with a runtime alias.
