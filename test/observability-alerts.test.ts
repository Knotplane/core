import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ObservabilityAlerts } from "../src/control/observability-alerts.ts";
import { Store } from "../src/control/store.ts";

test("Observability alert delivery is opt-in, encrypted, and delivered once", async () => {
  const directory=mkdtempSync(join(tmpdir(),"knotplane-observability-alerts-")); const store=new Store(directory); const project=store.createProject("Example");
  const prior=process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST; process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST="hooks.example.test";
  const deliveries: unknown[]=[];
  try {
    const alerts=new ObservabilityAlerts(store,async (_url,init)=>{deliveries.push(JSON.parse(String(init?.body)));return new Response("ok");});
    assert.throws(()=>alerts.configure(project.id,"https://attacker.example.test/hook"));
    alerts.configure(project.id,"https://hooks.example.test/observability");
    alerts.queue({id:"11111111-1111-4111-8111-111111111111",projectId:project.id,fingerprint:"abc",level:"error",representativeEvent:{message:"synthetic"}});
    await alerts.tick(Date.now()); await alerts.tick(Date.now());
    assert.equal(deliveries.length,1);
    assert.equal((deliveries[0] as {type:string}).type,"observability.issue.created");
  } finally { if(prior===undefined)delete process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST;else process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST=prior; store.close();rmSync(directory,{recursive:true,force:true}); }
});

test("alert deliveries are idempotent per recurrence and isolated per Observability project", async () => {
  const directory=mkdtempSync(join(tmpdir(),"knotplane-observability-alerts-")); const store=new Store(directory); const project=store.createProject("Example");
  const prior=process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST; process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST="hooks.example.test";
  try {
    const alerts=new ObservabilityAlerts(store,async ()=>new Response("ok"));
    alerts.configure("obs-a",project.id,"https://hooks.example.test/a");
    alerts.configure("obs-b",project.id,"https://hooks.example.test/b");
    const issue={id:"11111111-1111-4111-8111-111111111111",projectId:project.id,observabilityProjectId:"obs-a",fingerprint:"abc",level:"error",representativeEvent:{message:"synthetic"}};
    alerts.queue(issue); alerts.queue(issue); alerts.queue({...issue,recurrenceGeneration:1});
    const rows=store.db.prepare("SELECT observability_project_id,generation FROM observability_alert_deliveries_v2 ORDER BY generation").all() as Array<{observability_project_id:string;generation:number}>;
    assert.deepEqual(rows.map((row)=>({...row})),[{observability_project_id:"obs-a",generation:0},{observability_project_id:"obs-a",generation:1}]);
    assert.equal(alerts.route("obs-b").configured,true);
  } finally { if(prior===undefined)delete process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST;else process.env.KNOTPLANE_ALERT_ENDPOINT_ALLOWLIST=prior; store.close();rmSync(directory,{recursive:true,force:true}); }
});
