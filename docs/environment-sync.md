# Environment sync

Knotplane can copy selected service and resource declarations from one
Environment to another within the same Project. A selected sync creates the
same sealed Change and approval flow as every other configuration change.

```http
POST /api/v1/changes/sync
Content-Type: application/json

{
  "environmentId": "target-environment-id",
  "sourceEnvironmentId": "source-environment-id",
  "selection": {
    "services": ["api", "worker"],
    "resources": ["db"]
  }
}
```

Both lists are required. At least one name must be selected. A name is copied
only when it exists in an open source Environment in the same Project. The
endpoint accepts no service declarations, actions, variables, or overrides.
It derives the requested configuration from the source and returns a regular
Change. A protected target remains `awaiting_approval` until it is approved.

Secrets, variable values, application data, and custom domains do not cross
the Environment boundary. Existing target values remain in place when a
selected service is updated. Services and resources not selected are retained.

Dependencies are explicit. A selected service may bind a resource only when
that resource is also selected or an identical-type target resource already
exists. Link and RPC targets must be selected or already be compatible in the
target. When a caller change needs a receiver-side RPC permission refresh, add
that receiver to the selection. Knotplane rejects the plan instead of changing
an unselected service.

The existing `POST /api/v1/changes` source-only sync continues to copy the
complete source Environment. Use the selected-sync endpoint whenever the
scope must be reviewed item by item.
