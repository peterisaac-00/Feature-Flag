import { startApiServer } from "../server-runtime.ts";
import {
  createDemoDatabase,
  DemoError,
  getFreePort,
  loadDemoEnv,
  postJson,
  provisionManagementKey,
  type CreatedFlag,
  type EvaluationDecision,
  type IssuedEvaluationKey,
} from "./demo-support.ts";

async function main(): Promise<void> {
  const { databaseUrl, redisUrl } = loadDemoEnv();
  const database = await createDemoDatabase(databaseUrl);
  let running: Awaited<ReturnType<typeof startApiServer>> | undefined;

  try {
    const managementKey = provisionManagementKey(database.url);
    console.log("M1 Feature Flag demo");
    console.log("1. Provisioned the first Management API key.");

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${String(port)}/api/v1`;
    running = await startApiServer({
      DATABASE_URL: database.url,
      REDIS_URL: redisUrl,
      PORT: String(port),
      LOG_LEVEL: "silent",
    });

    const evaluationKey = await postJson<IssuedEvaluationKey>(
      `${baseUrl}/api-keys`,
      managementKey,
      { type: "evaluation", name: "M1 Demo Evaluator" },
    );
    console.log(`2. Issued Evaluation API key ${evaluationKey.id}.`);

    const enabledFlag = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
      key: "m1-demo-enabled",
      name: "M1 demo enabled",
      defaultValue: false,
      rolloutPercentage: 100,
      rules: [{ conditions: [] }],
    });
    console.log(`3. Created flag "${enabledFlag.key}" with a catch-all rule and 100% rollout.`);

    const enabledDecision = await postJson<EvaluationDecision>(
      `${baseUrl}/evaluate`,
      evaluationKey.key,
      { flagKey: enabledFlag.key, context: { userId: "user-1042" } },
    );
    if (enabledDecision.enabled !== true || enabledDecision.reason !== "RULE_MATCH") {
      throw new DemoError("Expected the 100% rollout flag to return enabled true with RULE_MATCH.");
    }
    console.log("4. Evaluated user-1042:", JSON.stringify(enabledDecision));

    const excludedFlag = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
      key: "m1-demo-excluded",
      name: "M1 demo excluded",
      defaultValue: true,
      rolloutPercentage: 0,
      rules: [{ conditions: [] }],
    });
    console.log(`5. Created flag "${excludedFlag.key}" with a catch-all rule and 0% rollout.`);

    const excludedDecision = await postJson<EvaluationDecision>(
      `${baseUrl}/evaluate`,
      evaluationKey.key,
      { flagKey: excludedFlag.key, context: { userId: "user-1042" } },
    );
    if (excludedDecision.enabled !== false || excludedDecision.reason !== "ROLLOUT_EXCLUDED") {
      throw new DemoError("Expected the 0% rollout flag to return enabled false with ROLLOUT_EXCLUDED.");
    }
    console.log("6. Evaluated user-1042:", JSON.stringify(excludedDecision));
    console.log("Demo complete.");
  } finally {
    try {
      await running?.close();
    } finally {
      await database.drop();
    }
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof DemoError) {
    process.stderr.write(`Demo failed: ${error.message}\n`);
  } else {
    const errorClass = error instanceof Error ? error.name : typeof error;
    process.stderr.write(
      `Demo failed: unexpected ${errorClass}. Check that PostgreSQL and Redis are running and Backend/.env is configured.\n`,
    );
  }
  process.exitCode = 1;
}
