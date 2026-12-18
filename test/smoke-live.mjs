import { startServer } from "../lib/server.mjs";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = path.join(os.homedir(), ".config", "magpie");
const srv = await startServer({ port: 0, configDir: dir });
const base = `http://127.0.0.1:${srv.port}`;
try {
  const html = await fetch(base + "/").then((r) => r.text());
  const key = /name="api-monitor-key" content="([^"]+)"/.exec(html)?.[1];
  const res = await fetch(base + "/api/stations?days=7&refresh=1", { headers: { "x-api-monitor-key": key } });
  const body = await res.json();
  const providers = JSON.parse(readFileSync(path.join(dir, "providers.json"), "utf8"));
  const rawKeys = providers.providers.map((p) => p.key).filter(Boolean);
  const text = JSON.stringify(body);
  for (const st of body.stations) {
    console.log(
      JSON.stringify({
        id: st.id,
        name: st.name,
        kind: st.kind,
        origin: st.origin,
        ok: st.ok,
        balance: st.balance,
        todayReq: st.today?.requests,
        todayTok: st.today?.totalTokens,
        todayCost: st.today?.actualCost,
        costEst: st.today?.costEstimated,
        periodCost: st.period?.actualCost,
        models: (st.models || []).length,
        recent: (st.recent || []).length,
        source: st.usageSource,
        errors: st.errors,
        keyMasked: st.keyMasked,
      }),
    );
  }
  console.log("stations:", body.stations.length);
  console.log("raw key leaked:", rawKeys.some((k) => text.includes(k)));
  console.log("html has key meta:", !!key);
} finally {
  await srv.close();
}
