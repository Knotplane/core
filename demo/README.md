# Local demo image

Build once before adding a demo service in Knotplane.

```bash
docker build -t knotplane-demo:local ./demo
```

The image serves HTTP on port 3000 and responds to `/health`.
