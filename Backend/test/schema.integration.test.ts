import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createMigratedTestDatabase, type MigratedTestDatabase } from "./helpers/test-database.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

interface DriverAdapterError {
  cause?: {
    originalCode?: unknown;
    code?: unknown;
    originalMessage?: unknown;
    message?: unknown;
  };
}

interface CaughtPrismaError {
  code?: unknown;
  meta?: {
    driverAdapterError?: DriverAdapterError;
  };
  message?: unknown;
}

interface ExpectedDatabaseError {
  code: string;
  dbCode?: string;
  constraint?: string;
}

async function captureError(promise: Promise<unknown>): Promise<CaughtPrismaError> {
  try {
    await promise;
  } catch (error) {
    return error as CaughtPrismaError;
  }
  throw new Error("Expected the database operation to fail, but it succeeded");
}

async function expectDatabaseError(promise: Promise<unknown>, expected: ExpectedDatabaseError): Promise<CaughtPrismaError> {
  const error = await captureError(promise);
  expect(error.code).toBe(expected.code);

  if (expected.dbCode !== undefined) {
    const cause = error.meta?.driverAdapterError?.cause;
    expect(cause?.originalCode ?? cause?.code).toBe(expected.dbCode);
    if (expected.constraint !== undefined) {
      expect(String(cause?.originalMessage ?? cause?.message ?? "")).toContain(expected.constraint);
    }
  }

  return error;
}

describe("M1.2 schema and migration", () => {
  let database: MigratedTestDatabase;
  let prisma: PrismaClient;

  beforeAll(async () => {
    database = await createMigratedTestDatabase();
    prisma = database.prisma;
  }, 120_000);

  afterAll(async () => {
    if (database) {
      await database.drop();
    }
  }, 60_000);

  beforeEach(async () => {
    await prisma.$executeRawUnsafe(
      'TRUNCATE TABLE "audit_logs", "rule_conditions", "targeting_rules", "api_keys", "flags"',
    );
  });

  it("applies the initial migration to a clean database", async () => {
    const migrations = await prisma.$queryRaw<
      Array<{ migration_name: string; finished_at: Date | null; rolled_back_at: Date | null }>
    >`
      SELECT migration_name, finished_at, rolled_back_at
      FROM "_prisma_migrations"
      ORDER BY started_at ASC
    `;

    expect(migrations).toHaveLength(1);
    expect(migrations[0]?.migration_name).toBe("20261221184109_init");
    expect(migrations[0]?.finished_at).toBeInstanceOf(Date);
    expect(migrations[0]?.rolled_back_at).toBeNull();
  });

  it("creates UUID primary keys and UTC timestamps, with PostgreSQL UUID defaults", async () => {
    const apiKey = await prisma.apiKey.create({
      data: { type: "management", keyHash: HASH_A },
    });
    expect(apiKey.id).toMatch(UUID_PATTERN);
    expect(apiKey.createdAt).toBeInstanceOf(Date);

    const inserted = await prisma.$queryRaw<Array<{ id: string; createdAt: Date }>>`
      INSERT INTO "flags" ("key", "defaultValue", "updatedAt")
      VALUES ('uuid-default', true, CURRENT_TIMESTAMP)
      RETURNING "id", "createdAt"
    `;

    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.id).toMatch(UUID_PATTERN);
    expect(inserted[0]?.createdAt).toBeInstanceOf(Date);
  });

  it("persists ordered rules and conditions, and cascades rule deletes from a flag", async () => {
    const flag = await prisma.flag.create({
      data: {
        key: "checkout-v2",
        name: "Checkout v2",
        description: "New checkout flow",
        defaultValue: false,
        rolloutPercentage: 25,
        rules: {
          create: [
            {
              position: 0,
              conditions: {
                create: [
                  { position: 0, attribute: "country", operator: "in", values: ["DE", "FR"] },
                  { position: 1, attribute: "plan", operator: "equals", values: ["pro"] },
                ],
              },
            },
            { position: 1 },
          ],
        },
      },
      include: {
        rules: {
          orderBy: { position: "asc" },
          include: { conditions: { orderBy: { position: "asc" } } },
        },
      },
    });

    expect(flag.id).toMatch(UUID_PATTERN);
    expect(flag.rules.map((rule) => rule.position)).toEqual([0, 1]);

    const firstRule = flag.rules[0];
    const secondRule = flag.rules[1];
    expect(firstRule?.conditions.map((condition) => condition.position)).toEqual([0, 1]);
    expect(firstRule?.conditions.map((condition) => condition.operator)).toEqual(["in", "equals"]);
    expect(firstRule?.conditions[0]?.values).toEqual(["DE", "FR"]);
    expect(secondRule?.conditions).toEqual([]);

    const firstCondition = firstRule?.conditions[0];
    if (!firstCondition) {
      throw new Error("Expected the first rule to have a condition");
    }
    const conditionWithParents = await prisma.ruleCondition.findUniqueOrThrow({
      where: { id: firstCondition.id },
      include: { rule: { include: { flag: true } } },
    });
    expect(conditionWithParents.rule.id).toBe(firstRule?.id);
    expect(conditionWithParents.rule.flag.id).toBe(flag.id);

    await prisma.flag.delete({ where: { id: flag.id } });
    await expect(prisma.targetingRule.count()).resolves.toBe(0);
    await expect(prisma.ruleCondition.count()).resolves.toBe(0);
  });

  it("enforces foreign keys and per-parent rule and condition positions", async () => {
    await expectDatabaseError(
      prisma.targetingRule.create({ data: { flagId: randomUUID(), position: 0 } }),
      { code: "P2003" },
    );

    const flag = await prisma.flag.create({
      data: { key: "fk-flag", defaultValue: false },
    });
    const rule = await prisma.targetingRule.create({
      data: { flagId: flag.id, position: 0 },
    });

    await expectDatabaseError(
      prisma.ruleCondition.create({
        data: { ruleId: randomUUID(), position: 0, attribute: "plan", operator: "equals", values: ["pro"] },
      }),
      { code: "P2003" },
    );
    await expectDatabaseError(
      prisma.targetingRule.create({ data: { flagId: flag.id, position: 0 } }),
      { code: "P2002" },
    );

    const condition = await prisma.ruleCondition.create({
      data: { ruleId: rule.id, position: 0, attribute: "plan", operator: "equals", values: ["pro"] },
    });
    await expectDatabaseError(
      prisma.ruleCondition.create({
        data: { ruleId: rule.id, position: 0, attribute: "country", operator: "equals", values: ["DE"] },
      }),
      { code: "P2002" },
    );

    const otherFlag = await prisma.flag.create({
      data: { key: "fk-flag-other", defaultValue: false },
    });
    await expect(
      prisma.targetingRule.create({ data: { flagId: otherFlag.id, position: 0 } }),
    ).resolves.toMatchObject({ position: 0 });

    const secondFlagRule = await prisma.targetingRule.create({
      data: { flagId: flag.id, position: 1 },
    });
    await expect(
      prisma.ruleCondition.create({
        data: { ruleId: secondFlagRule.id, position: 0, attribute: "plan", operator: "equals", values: ["pro"] },
      }),
    ).resolves.toMatchObject({ ruleId: secondFlagRule.id });

    expect(condition.ruleId).toBe(rule.id);
  });

  it("keeps flag keys unique across active and archived flags", async () => {
    const flag = await prisma.flag.create({
      data: { key: "unique-flag", defaultValue: true },
    });

    await expectDatabaseError(
      prisma.flag.create({ data: { key: "unique-flag", defaultValue: false } }),
      { code: "P2002" },
    );

    const archived = await prisma.flag.update({
      where: { id: flag.id },
      data: { archivedAt: new Date() },
    });
    expect(archived.archivedAt).toBeInstanceOf(Date);

    await expectDatabaseError(
      prisma.flag.create({ data: { key: "unique-flag", defaultValue: false } }),
      { code: "P2002" },
    );

    await expect(prisma.flag.count({ where: { key: "unique-flag" } })).resolves.toBe(1);
  });

  it("enforces the rolloutPercentage check constraint from 0 to 100", async () => {
    const flag = await prisma.flag.create({
      data: { key: "rollout-bounds", defaultValue: false },
    });
    expect(flag.rolloutPercentage).toBe(0);

    for (const invalid of [-1, 101]) {
      await expectDatabaseError(
        prisma.$executeRawUnsafe(
          'UPDATE "flags" SET "rolloutPercentage" = $1 WHERE "id" = $2::uuid',
          invalid,
          flag.id,
        ),
        { code: "P2010", dbCode: "23514", constraint: "flags_rolloutPercentage_check" },
      );
    }

    for (const valid of [0, 50, 100]) {
      await prisma.$executeRawUnsafe(
        'UPDATE "flags" SET "rolloutPercentage" = $1 WHERE "id" = $2::uuid',
        valid,
        flag.id,
      );
      const updated = await prisma.flag.findUniqueOrThrow({ where: { id: flag.id } });
      expect(updated.rolloutPercentage).toBe(valid);
    }

    await expectDatabaseError(
      prisma.$executeRawUnsafe(
        `INSERT INTO "flags" ("key", "defaultValue", "rolloutPercentage", "updatedAt")
         VALUES ('rollout-check-insert', false, 150, CURRENT_TIMESTAMP)`,
      ),
      { code: "P2010", dbCode: "23514", constraint: "flags_rolloutPercentage_check" },
    );
  });

  it("stores API key types and unique key hashes under database constraints", async () => {
    const management = await prisma.apiKey.create({
      data: { type: "management", name: "Bootstrap", keyHash: HASH_A },
    });
    const evaluation = await prisma.apiKey.create({
      data: { type: "evaluation", keyHash: HASH_B },
    });

    expect(management.type).toBe("management");
    expect(management.name).toBe("Bootstrap");
    expect(management.revokedAt).toBeNull();
    expect(evaluation.type).toBe("evaluation");
    expect(evaluation.name).toBeNull();

    await expectDatabaseError(
      prisma.apiKey.create({ data: { type: "evaluation", keyHash: HASH_A } }),
      { code: "P2002" },
    );

    await expectDatabaseError(
      prisma.$executeRawUnsafe(
        `UPDATE "api_keys" SET "type" = 'invalid' WHERE "id" = $1::uuid`,
        management.id,
      ),
      { code: "P2010", dbCode: "22P02" },
    );
  });

  it("links audit entries to their flag and actor and prevents deleting referenced records", async () => {
    const flag = await prisma.flag.create({
      data: { key: "audited-flag", defaultValue: false },
    });
    const actor = await prisma.apiKey.create({
      data: { type: "management", name: "Deploy Bot", keyHash: HASH_A },
    });

    const audit = await prisma.auditLog.create({
      data: {
        flagId: flag.id,
        flagKey: flag.key,
        actorApiKeyId: actor.id,
        actorName: actor.name,
        action: "created",
        changes: {
          defaultValue: { from: null, to: false },
          rolloutPercentage: { from: null, to: 0 },
        },
      },
      include: { flag: true, actor: true },
    });

    expect(audit.id).toMatch(UUID_PATTERN);
    expect(audit.createdAt).toBeInstanceOf(Date);
    expect(audit.flag.key).toBe("audited-flag");
    expect(audit.actor.id).toBe(actor.id);
    expect(audit.actorName).toBe("Deploy Bot");
    expect(audit.changes).toEqual({
      defaultValue: { from: null, to: false },
      rolloutPercentage: { from: null, to: 0 },
    });

    await expectDatabaseError(
      prisma.auditLog.create({
        data: {
          flagId: randomUUID(),
          flagKey: "missing",
          actorApiKeyId: actor.id,
          actorName: actor.name,
          action: "created",
          changes: {},
        },
      }),
      { code: "P2003" },
    );
    await expectDatabaseError(
      prisma.auditLog.create({
        data: {
          flagId: flag.id,
          flagKey: flag.key,
          actorApiKeyId: randomUUID(),
          actorName: "Missing",
          action: "created",
          changes: {},
        },
      }),
      { code: "P2003" },
    );

    await expectDatabaseError(prisma.flag.delete({ where: { id: flag.id } }), { code: "P2003" });
    await expectDatabaseError(prisma.apiKey.delete({ where: { id: actor.id } }), { code: "P2003" });

    await prisma.flag.update({ where: { id: flag.id }, data: { archivedAt: new Date() } });
    await prisma.apiKey.update({ where: { id: actor.id }, data: { revokedAt: new Date() } });
    const retained = await prisma.auditLog.findUniqueOrThrow({
      where: { id: audit.id },
      include: { actor: true },
    });
    expect(retained.actorName).toBe("Deploy Bot");
    expect(retained.actor.revokedAt).toBeInstanceOf(Date);
  });

  it("defines the documented flag and audit list-order indexes and unique indexes", async () => {
    const indexes = await prisma.$queryRaw<Array<{ indexname: string; indexdef: string }>>`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = current_schema()
        AND indexname IN (
          'flags_updatedAt_id_idx',
          'audit_logs_createdAt_id_idx',
          'flags_key_key',
          'targeting_rules_flagId_position_key',
          'rule_conditions_ruleId_position_key',
          'api_keys_keyHash_key'
        )
    `;
    const byName = new Map(indexes.map((row) => [row.indexname, row.indexdef]));

    expect(byName.get("flags_updatedAt_id_idx")).toMatch(
      /ON public\.flags USING btree \("updatedAt" DESC, id DESC\)/,
    );
    expect(byName.get("audit_logs_createdAt_id_idx")).toMatch(
      /ON public\.audit_logs USING btree \("createdAt" DESC, id DESC\)/,
    );
    expect(byName.get("flags_key_key")).toContain("CREATE UNIQUE INDEX");
    expect(byName.get("targeting_rules_flagId_position_key")).toContain("CREATE UNIQUE INDEX");
    expect(byName.get("rule_conditions_ruleId_position_key")).toContain("CREATE UNIQUE INDEX");
    expect(byName.get("api_keys_keyHash_key")).toContain("CREATE UNIQUE INDEX");
  });
});
