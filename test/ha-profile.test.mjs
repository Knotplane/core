import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const read = (relative) => readFile(path.join(root, relative), 'utf8');
const run = promisify(execFile);

test('HA control profile keeps the ordinary Compose topology untouched and binds every mutable plane path', async () => {
  const [profile, readme] = await Promise.all([
    read('ha/compose.control-active-passive.yaml'),
    read('ha/README.md'),
  ]);
  for (const variable of ['DATA', 'AGENT', 'ROUTES', 'BACKUPS', 'CERTIFICATES', 'TUNNEL_ORIGIN', 'TUNNEL_CA', 'TUNNEL_CA_KEY']) {
    assert.match(profile, new RegExp(`KNOTPLANE_HA_${variable}_DIR`));
  }
  assert.match(profile, /KNOTPLANE_HA_VIP/);
  assert.match(readme, /STONITH/);
  assert.match(readme, /no-quorum-policy=stop/);
  assert.match(readme, /Do not run `docker compose up`/);
});

test('HA resource agents require both fencing and a promoted filesystem before starting', async () => {
  const control = await read('ha/ocf/knotplane-stack');
  assert.match(control, /KNOTPLANE_HA_FENCING_CONFIRMED/);
  assert.match(control, /pcs stonith status/);
  assert.match(control, /findmnt/);
  assert.match(control, /compose up --detach --no-build control agent ingress/);
  assert.doesNotMatch(control, /compose down/);
});

test('PostgreSQL profile uses a Patroni primary health check and needs three peers', async () => {
  const [compose, template, generator] = await Promise.all([
    read('ha/postgres/compose.patroni.yaml'),
    read('ha/postgres/haproxy.cfg.template'),
    read('ha/scripts/generate-postgres-router-config.sh'),
  ]);
  assert.match(compose, /PATRONI_SYNCHRONOUS_MODE/);
  assert.match(compose, /KNOTPLANE_HA_PATRONI_IMAGE/);
  assert.match(template, /GET \/primary/);
  assert.match(generator, /#peers\[@\].*>= 3/);
});

test('HA scripts are executable and the recovery drill needs explicit permission for a move', async () => {
  for (const relative of ['ha/ocf/knotplane-stack', 'ha/ocf/knotplane-postgres-router', 'ha/scripts/generate-postgres-router-config.sh', 'ha/scripts/recovery-drill.sh']) {
    const metadata = await stat(path.join(root, relative));
    assert.ok(metadata.mode & 0o100, `${relative} must be executable`);
  }
  const drill = await read('ha/scripts/recovery-drill.sh');
  assert.match(drill, /KNOTPLANE_HA_DRILL:-} == failover/);
  assert.match(drill, /pcs resource move knotplane-stack/);
});

test('router configuration only accepts three safe Patroni endpoints and emits primary checks', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'knotplane-ha-test-'));
  const config = path.join(directory, 'ha.env');
  const output = path.join(directory, 'postgres-router.cfg');
  await writeFile(config, [
    'KNOTPLANE_HA_POSTGRES_VIP=10.0.0.21',
    'KNOTPLANE_HA_PATRONI_ENDPOINTS=10.0.0.11:8008,10.0.0.12:8008,10.0.0.13:8008',
  ].join('\n'));
  await run(path.join(root, 'ha/scripts/generate-postgres-router-config.sh'), [config, path.join(root, 'ha/postgres/haproxy.cfg.template'), output]);
  const generated = await readFile(output, 'utf8');
  assert.match(generated, /bind 10\.0\.0\.21:5432/);
  assert.match(generated, /server patroni-10-0-0-11 10\.0\.0\.11:5432 check port 8008/);
  assert.match(generated, /httpchk GET \/primary/);
});
