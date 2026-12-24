import type { PrismaClient } from "@prisma/client";
import { createPrismaClient } from "../lib/prisma.ts";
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

function expectDecision(label: string, actual: EvaluationDecision, expected: EvaluationDecision): void {
  if (
    actual.flagKey !== expected.flagKey ||
    actual.enabled !== expected.enabled ||
    actual.reason !== expected.reason
  ) {
    throw new DemoError(
      `${label} expected ${JSON.stringify(expected)} but received ${JSON.stringify(actual)}.`,
    );
  }
}

async function seedCorruptedFlag(
  prisma: PrismaClient,
  key: string,
  defaultValue: boolean,
): Promise<void> {
  await prisma.flag.create({
    data: {
      key,
      name: `Fallback demo (defaultValue ${String(defaultValue)})`,
      defaultValue,
      rolloutPercentage: 100,
      rules: {
        create: [
          {
            position: 0,
            conditions: {
              create: [
                {
                  position: 0,
                  attribute: "country",
                  operator: "equals",
                  // Invalid stored configuration: equals requires exactly one value.
                  values: ["DE", "US"],
                },
              ],
            },
          },
        ],
      },
    },
  });
}

async function seedArchivedFlag(prisma: PrismaClient, key: string): Promise<void> {
  await prisma.flag.create({
    data: {
      key,
      name: "Archived demo flag",
      defaultValue: true,
      rolloutPercentage: 100,
      archivedAt: new Date(),
      rules: {
        create: [{ position: 0, conditions: { create: [] } }],
      },
    },
  });
}

async function main(): Promise<void> {
  const { databaseUrl, redisUrl } = loadDemoEnv();
  const database = await createDemoDatabase(databaseUrl);
  let running: Awaited<ReturnType<typeof startApiServer>> | undefined;
  let prisma: PrismaClient | undefined;

  try {
    const managementKey = provisionManagementKey(database.url);
    console.log("M2 Feature Flag decision matrix demo");
    console.log("1. Provisioned the first Management API key.");

    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${String(port)}/api/v1`;
    running = await startApiServer({
      DATABASE_URL: database.url,
      REDIS_URL: redisUrl,
      PORT: String(port),
      LOG_LEVEL: "silent",
    });
    prisma = createPrismaClient(database.url);

    const evaluationKey = await postJson<IssuedEvaluationKey>(
      `${baseUrl}/api-keys`,
      managementKey,
      { type: "evaluation", name: "M2 Demo Evaluator" },
    );
    console.log(`2. Issued Evaluation API key ${evaluationKey.id}.`);

    const workedExample = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
      key: "new-checkout",
      name: "New checkout",
      defaultValue: false,
      rolloutPercentage: 10,
      rules: [
        {
          conditions: [{ attribute: "country", operator: "in", values: ["DE", "FR"] }],
        },
        { conditions: [] },
      ],
    });
    console.log(
      `3. Created flag "${workedExample.key}" with a DE/FR rule, a catch-all rule, and 10% rollout.`,
    );

    const evaluate = async (
      flagKey: string,
      context: Record<string, string>,
      label: string,
      expected: EvaluationDecision,
    ): Promise<void> => {
      const decision = await postJson<EvaluationDecision>(`${baseUrl}/evaluate`, evaluationKey.key, {
        flagKey,
        context,
      });
      expectDecision(label, decision, expected);
      console.log(`   ${label}: ${JSON.stringify(decision)}`);
    };

    await evaluate(
      workedExample.key,
      { userId: "user-33", country: "DE" },
      "DE/user-33 (country rule, inside rollout)",
      { flagKey: "new-checkout", enabled: true, reason: "RULE_MATCH" },
    );
    await evaluate(
      workedExample.key,
      { userId: "user-1042", country: "DE" },
      "DE/user-1042 (country rule, outside rollout)",
      { flagKey: "new-checkout", enabled: false, reason: "ROLLOUT_EXCLUDED" },
    );
    await evaluate(
      workedExample.key,
      { userId: "user-33", country: "US" },
      "US/user-33 (catch-all rule, inside rollout)",
      { flagKey: "new-checkout", enabled: true, reason: "RULE_MATCH" },
    );
    await evaluate(
      workedExample.key,
      { userId: "user-1042", country: "US" },
      "US/user-1042 (catch-all rule, outside rollout)",
      { flagKey: "new-checkout", enabled: false, reason: "ROLLOUT_EXCLUDED" },
    );

    const noRuleMatch = await postJson<CreatedFlag>(`${baseUrl}/flags`, managementKey, {
      key: "no-rule-match",
      name: "No rule match",
      defaultValue: true,
      rolloutPercentage: 100,
      rules: [],
    });
    console.log(`4. Created flag "${noRuleMatch.key}" with no rules and 100% rollout.`);
    await evaluate(
      noRuleMatch.key,
      { userId: "user-1042", country: "DE" },
      "NO_RULE_MATCH",
      { flagKey: "no-rule-match", enabled: false, reason: "NO_RULE_MATCH" },
    );

    if (prisma === undefined) {
      throw new DemoError("Demo database client was not initialized.");
    }

    console.log("5. Seeded active flags with invalid stored configurations for DEFAULT fallback.");
    for (const defaultValue of [true, false]) {
      const fallbackKey = `fallback-default-${String(defaultValue)}`;
      await seedCorruptedFlag(prisma, fallbackKey, defaultValue);
      await evaluate(
        fallbackKey,
        { userId: "user-1042", country: "DE" },
        `DEFAULT/defaultValue=${String(defaultValue)}`,
        { flagKey: fallbackKey, enabled: defaultValue, reason: "DEFAULT" },
      );
    }

    await evaluate(
      "missing-flag",
      { userId: "user-1042", country: "DE" },
      "FLAG_NOT_FOUND",
      { flagKey: "missing-flag", enabled: false, reason: "FLAG_NOT_FOUND" },
    );

    await seedArchivedFlag(prisma, "archived-flag");
    console.log("6. Seeded an archived flag (archive route arrives in M3).");
    await evaluate(
      "archived-flag",
      { userId: "user-1042", country: "DE" },
      "FLAG_ARCHIVED",
      { flagKey: "archived-flag", enabled: false, reason: "FLAG_ARCHIVED" },
    );

    console.log("Decision matrix demo complete.");
  } finally {
    try {
      await prisma?.$disconnect();
    } finally {
      try {
        await running?.close();
      } finally {
        await database.drop();
      }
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
