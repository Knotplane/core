# Release benchmark

`test/e2e/release-benchmark.mjs` measures a small, repeatable single-host
release workload. It is an opt-in acceptance drill, not a load test and not a
capacity promise. A run uses one new Project, Environment, and Web Service;
each sample creates and then deletes only a new Resource Group to assert
data-plane cleanup. The Web Service is stopped when the script finishes.

Each iteration records wall-clock timing for a quota-bounded Resource Group
create/cleanup, Micro DB create and write, static Site create and publish,
first trusted Worker execution, Web service deployment, and stopped-to-running
recovery. It also samples the Control and Agent Docker CPU and memory displays
after the recovery. Output is one JSON record with sample count, p50, p95,
maximum, error count, and raw container usage strings. It never prints an
owner password, session cookie, service configuration values, or application
payloads.

## Safe execution

The script refuses to run unless all of these are set:

```sh
KNOTPLANE_E2E=1
KNOTPLANE_E2E_COMPOSE_PROJECT=knotplane-e2e-release
KNOTPLANE_E2E_URL=http://127.0.0.1:4310/api/v1/
KNOTPLANE_E2E_PASSWORD_FILE=/private/path/owner-password
KNOTPLANE_BENCHMARK_INSTANCE_ID=00000000-0000-0000-0000-000000000000
```

The password file must be outside this repository, regular, and mode `0600`.
The Compose project name must match `knotplane-e2e-*`.
The Control URL must be an explicit loopback `http` port. Before it reads the
password, logs in, builds a fixture, or changes Knotplane state, the script
requires exactly one running Compose `control`, `agent`, and `ingress`
container. It then verifies that the Control Docker `4310/tcp` loopback
binding equals that URL, and reads
`/data/control.sqlite` read-only inside that container and requires its
`settings.instance_id` to exactly equal `KNOTPLANE_BENCHMARK_INSTANCE_ID`.
Obtain the UUID only from the dedicated test instance, for example with the
same read-only query used by the script; never point this drill at a shared or
production instance.

All Control API fetches, including login and response bodies, share the bounded
E2E timeout and reject HTTP redirects. A timeout is recorded as a failed
iteration when it occurs during a sample, and the reusable benchmark service
is still stopped in cleanup. Failures record the original benchmark stage and
a safe classification only (`timeout`, `wait_timeout`, `operation_failed`,
`service_failed`, `http_client`, `http_server`, `transport`, `assertion`, or
`operation`); cleanup never
replaces the original stage, and response bodies, exception messages, cookies,
and secrets are not emitted. Terminal service/operation states stop waiting immediately rather
than consuming the full timeout. Build the local fixture image and start that
dedicated Compose project first. The script creates an image named
`knotplane-release-benchmark:<unique-id>` and does not remove the project,
Docker data, or image. Remove those only after inspecting the dedicated test
project.

The default is one iteration. `KNOTPLANE_BENCHMARK_ITERATIONS` bounds a
counted run. Setting a duration instead runs samples until the deadline (even
when the iteration default is one), with a pause between samples; it does not
enter a final tight loop when less than one interval remains. For a bounded
soak run:

```sh
KNOTPLANE_BENCHMARK_DURATION_SECONDS=3600 \
KNOTPLANE_BENCHMARK_INTERVAL_SECONDS=60 \
node test/e2e/release-benchmark.mjs
```

Iterations are limited to 1–1000, duration to 0–86400 seconds, and interval to
5–3600 seconds. A duration must be at least one interval. The JSON includes
attempts, successful iterations, non-secret failed iteration stages, p50/p95,
and CPU/RAM strings sampled from Docker after every successful sample. Start
with one iteration on a new host. Record the JSON result alongside host CPU,
RAM, storage size, Docker version, image versions, and other running workloads.

The benchmark intentionally leaves its stopped service and one project and
environment for post-run inspection; their deletion is not available through
the current Control API. Between independent runs, use a fresh dedicated
Compose volume/project or explicitly inspect and remove the test database.
Do not use high iteration counts as a substitute for capacity testing.

## Reference measurement (2026-12-17)

The following is a local, isolated five-sample reference measurement from
release candidate `08cc849`, using locally built images. The host was Docker
Desktop 28.0.4 on Linux aarch64 inside a 10-vCPU, 7.654-GiB VM. Other Docker
containers were present, so these are comparative baseline observations, not
host capacity, a performance guarantee, a minimum requirement, or an SLA.

| Operation | p50 | p95 |
| --- | ---: | ---: |
| Micro DB create | 19.67 ms | 35.66 ms |
| Micro DB write | 6.95 ms | 7.99 ms |
| Static Site create | 4.69 ms | 5.24 ms |
| Static Site publish | 4.68 ms | 10.39 ms |
| Worker cold run | 1407.51 ms | 2031.92 ms |
| Web service deploy | 11894.99 ms | 12532.90 ms |
| Web service stop-to-running recovery | 13118.02 ms | 13822.77 ms |

After recovery, the Agent sample range was 54.12–56.50 MiB and 0.11–0.40%
CPU; Control was 112.0–113.6 MiB and 0.55–1.53% CPU. These are post-workload
samples and must not be mixed with the earlier idle readings (Agent 55.40 MiB,
0.21%; Control 83.36 MiB, 0.43%). Group create/cleanup timing was added after
this run, so it has no five-sample baseline yet.

For a lightweight trial host, start planning at the Notion 8-GB memory
baseline, then run this drill with the intended images and workload before
raising concurrency. That planning starting point is deliberately separate
from supported minimums and any future SLA: actual sizing also depends on
service images, persistent data, CPU limits, storage, traffic, and uptime
requirements.

The drill uses a short-lived trusted Worker solely to measure the implemented
runtime path. It does not prove safe execution of untrusted code. The service
fixture is local only. Public DNS, external TLS, production egress, and
multi-node capacity need separate validation.
