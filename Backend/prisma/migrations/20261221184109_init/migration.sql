-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "ApiKeyType" AS ENUM ('management', 'evaluation');

-- CreateEnum
CREATE TYPE "RuleOperator" AS ENUM ('equals', 'not_equals', 'in', 'not_in');

-- CreateEnum
CREATE TYPE "AuditAction" AS ENUM ('created', 'updated', 'archived');

-- CreateTable
CREATE TABLE "flags" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "key" VARCHAR(64) NOT NULL,
    "name" VARCHAR(120),
    "description" VARCHAR(500),
    "defaultValue" BOOLEAN NOT NULL,
    "rolloutPercentage" INTEGER NOT NULL DEFAULT 0,
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "flags_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "flags_rolloutPercentage_check" CHECK ("rolloutPercentage" >= 0 AND "rolloutPercentage" <= 100)
);

-- CreateTable
CREATE TABLE "targeting_rules" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "flagId" UUID NOT NULL,
    "position" INTEGER NOT NULL,

    CONSTRAINT "targeting_rules_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "rule_conditions" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "ruleId" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "attribute" VARCHAR(64) NOT NULL,
    "operator" "RuleOperator" NOT NULL,
    "values" TEXT[],

    CONSTRAINT "rule_conditions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "api_keys" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "type" "ApiKeyType" NOT NULL,
    "name" TEXT,
    "keyHash" CHAR(64) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "api_keys_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "flagId" UUID NOT NULL,
    "flagKey" VARCHAR(64) NOT NULL,
    "actorApiKeyId" UUID NOT NULL,
    "actorName" TEXT,
    "action" "AuditAction" NOT NULL,
    "changes" JSONB NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "flags_key_key" ON "flags"("key");

-- CreateIndex
CREATE INDEX "flags_updatedAt_id_idx" ON "flags"("updatedAt" DESC, "id" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "targeting_rules_flagId_position_key" ON "targeting_rules"("flagId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "rule_conditions_ruleId_position_key" ON "rule_conditions"("ruleId", "position");

-- CreateIndex
CREATE UNIQUE INDEX "api_keys_keyHash_key" ON "api_keys"("keyHash");

-- CreateIndex
CREATE INDEX "audit_logs_createdAt_id_idx" ON "audit_logs"("createdAt" DESC, "id" DESC);

-- AddForeignKey
ALTER TABLE "targeting_rules" ADD CONSTRAINT "targeting_rules_flagId_fkey" FOREIGN KEY ("flagId") REFERENCES "flags"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "rule_conditions" ADD CONSTRAINT "rule_conditions_ruleId_fkey" FOREIGN KEY ("ruleId") REFERENCES "targeting_rules"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_flagId_fkey" FOREIGN KEY ("flagId") REFERENCES "flags"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actorApiKeyId_fkey" FOREIGN KEY ("actorApiKeyId") REFERENCES "api_keys"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
