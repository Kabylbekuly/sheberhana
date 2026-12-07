import { test } from "node:test";
import assert from "node:assert/strict";
import { UsageSummarySchema } from "@sheberhana/shared";
import { makeScenario } from "./helpers/scenario.ts";

// Путь через собранный сервис: модель → агент → запуск на проекте → расход агента.

test("модель → агент → запуск на проекте → расход агента", async () => {
  const s = await makeScenario();
  try {
    const engines = await s.api("GET", "/api/engines");
    assert.equal(engines.status, 200);
    assert.ok(engines.body.some((e: { name: string }) => e.name === "fake"));

    const model = await s.api("POST", "/api/models", { provider: "fake", model_id: "fake-1", connection: "cli" });
    assert.equal(model.status, 201, JSON.stringify(model.body));

    const agent = await s.api("POST", "/api/agents", {
      name: "alice",
      role: "worker",
      engine: "fake",
      model: "fake-1",
      instruction: "Пиши коротко.",
      budget_usd: 5,
    });
    assert.equal(agent.status, 201, JSON.stringify(agent.body));
    const agentId = agent.body.id as number;

    await s.mk("SPR-1-A-ONE", "src/one/");
    const start = await s.api("POST", "runners/agent", { agent_id: agentId });
    assert.equal(start.status, 201, JSON.stringify(start.body));
    assert.deepEqual(start.body.started, ["alice"]);
    await s.waitIdle();

    const t = await s.task("SPR-1-A-ONE");
    assert.equal(t.owner, "alice");

    const u = await s.api("GET", `/api/usage?by=agent&agent=${agentId}`);
    assert.equal(u.status, 200, JSON.stringify(u.body));
    const sum = UsageSummarySchema.parse(u.body);
    assert.equal(sum.rows.length, 1);
    assert.equal(sum.rows[0]!.key, "alice");
  } finally {
    await s.close();
  }
});

test("новые маршруты закрыты токеном", async () => {
  const s = await makeScenario();
  try {
    const calls: Array<[string, string]> = [
      ["GET", "/api/models"],
      ["GET", "/api/models/discover"],
      ["POST", "/api/models"],
      ["GET", "/api/agents"],
      ["POST", "/api/agents"],
      ["GET", "/api/engines"],
      ["POST", "/api/engines/fake/ping"],
      ["POST", `/api/projects/${s.projectId}/runners/agent`],
      ["GET", "/api/usage?by=agent"],
    ];
    for (const [method, url] of calls) {
      const res = await s.app.inject({ method: method as "GET", url, ...(method === "POST" ? { payload: {} } : {}) });
      assert.equal(res.statusCode, 401, `${method} ${url}`);
    }
  } finally {
    await s.close();
  }
});
