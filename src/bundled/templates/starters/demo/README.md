# Local demo image

This official starter is bundled into `Knotplane/core` at
`src/bundled/templates/starters/demo`. A compatibility link at `core/demo`
means an operator can still build it from the core checkout.

```bash
docker build -t knotplane-demo:local ./demo
```

The image serves HTTP on port 3000 and responds to `/health`.
