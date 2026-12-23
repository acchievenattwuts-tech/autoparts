import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../lib/generated/prisma";
import { databaseConnection } from "../../lib/db-tls";

const connectionString = process.env.DATABASE_URL;

if (!connectionString) {
  throw new Error("DATABASE_URL is required.");
}

async function main() {
  const adapter = new PrismaPg({
    ...databaseConnection(connectionString),
    max: 1,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 5_000,
  });

  const db = new PrismaClient({
    adapter,
    log: ["error"],
  });

  try {
    const userCount = await db.user.count();
    const productCount = await db.product.count();
    const siteContentCount = await db.siteContent.count();

    console.log(
      JSON.stringify(
        {
          ok: true,
          userCount,
          productCount,
          siteContentCount,
        },
        null,
        2,
      ),
    );
  } finally {
    await db.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
