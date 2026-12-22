import type { PrismaClient } from "@prisma/client";
import { generateApiKey, hashApiKey } from "./lib/api-keys.ts";

export interface ProvisionedManagementKey {
  readonly id: string;
  readonly createdAt: Date;
}

export class ManagementKeyAlreadyProvisionedError extends Error {
  constructor() {
    super("An active Management API key already exists. Create additional keys through the Management API instead.");
    this.name = "ManagementKeyAlreadyProvisionedError";
  }
}

export async function provisionFirstManagementApiKey(
  prisma: PrismaClient,
): Promise<{ apiKey: string; record: ProvisionedManagementKey }> {
  const apiKey = generateApiKey("management");
  const keyHash = hashApiKey(apiKey);

  const record = await prisma.$transaction(async (tx) => {
    // Serialize provisioning so two concurrent invocations cannot both create a "first" key.
    await tx.$executeRawUnsafe('LOCK TABLE "api_keys" IN SHARE ROW EXCLUSIVE MODE');

    const existing = await tx.apiKey.findFirst({
      where: { type: "management", revokedAt: null },
      select: { id: true },
    });
    if (existing) {
      throw new ManagementKeyAlreadyProvisionedError();
    }

    return tx.apiKey.create({
      data: { type: "management", keyHash },
      select: { id: true, createdAt: true },
    });
  });

  return { apiKey, record };
}
