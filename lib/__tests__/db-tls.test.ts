import assert from "node:assert/strict";
import { X509Certificate } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join, relative } from "node:path";
import test from "node:test";
import { Client } from "pg";

import { isTransientDbError } from "@/lib/db";
import { databaseConnection, SUPABASE_ROOT_CAS } from "@/lib/db-tls";

const REPO_ROOT = process.cwd();
const POOLER = "postgresql://postgres.ref:pa%24s@aws-1-ap-southeast-1.pooler.supabase.com:6543/postgres";

test("every Supabase host gets TLS with the certificate verified", () => {
  for (const url of [
    POOLER,
    POOLER.replace(":6543", ":5432"),
    "postgresql://postgres:x@db.abcdefghijklmnop.supabase.co:5432/postgres",
    "postgresql://postgres:x@AWS-1-AP-SOUTHEAST-1.POOLER.SUPABASE.COM:6543/postgres",
  ]) {
    const connection = databaseConnection(url);
    assert.equal(connection.connectionString, url, "the URL is passed through untouched");
    assert.deepEqual(connection.ssl, { ca: [...SUPABASE_ROOT_CAS], rejectUnauthorized: true });
  }
});

test("SSL parameters left in the URL cannot weaken what node-postgres ends up using", () => {
  for (const query of ["sslmode=disable", "sslmode=no-verify", "sslmode=require&uselibpqcompat=true", "ssl=0"]) {
    const client = new Client(databaseConnection(`${POOLER}?pgbouncer=true&${query}`));
    const { ssl } = client as unknown as { ssl: { rejectUnauthorized?: boolean; ca?: string[] } };
    assert.equal(ssl.rejectUnauthorized, true, query);
    assert.equal(ssl.ca?.length, SUPABASE_ROOT_CAS.length, query);
    assert.equal(client.password, "pa$s", "rewriting the query string keeps the password intact");
  }
  assert.match(databaseConnection(`${POOLER}?pgbouncer=true&sslmode=disable`).connectionString ?? "", /\?pgbouncer=true$/);
});

test("local databases and look-alike hosts are left as they are", () => {
  for (const url of [
    "postgresql://test:test@127.0.0.1:1/placeholder",
    "postgresql://postgres:postgres@localhost:5432/dev?sslmode=disable",
    "postgresql://u:p@supabase.com.example.org:5432/x",
    "postgresql://u:p@notsupabase.com:5432/x",
    "/var/run/postgresql",
    undefined,
  ]) {
    assert.deepEqual(databaseConnection(url), { connectionString: url });
  }
});

test("the bundled root CAs are the ones Supabase publishes and are not about to expire", () => {
  const roots = SUPABASE_ROOT_CAS.map((pem) => new X509Certificate(pem));
  assert.deepEqual(
    roots.map((root) => root.fingerprint256),
    [
      "80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA",
      "5F:9B:77:95:1A:7A:A1:30:3F:9B:58:EE:A9:BF:A8:9E:35:8C:FD:C1:5F:97:86:FF:10:D4:93:0A:72:2C:9A:E2",
    ],
  );
  const oneYearAhead = Date.now() + 365 * 24 * 60 * 60 * 1000;
  for (const root of roots) {
    assert.ok(root.ca && root.verify(root.publicKey), root.subject);
    assert.ok(Date.parse(root.validTo) > oneYearAhead, `${root.validTo}: add the replacement Supabase root CA`);
  }
});

test("a socket dropped during the TLS handshake is retried like any other dropped connect", async () => {
  // Accepts the TLS request ("S"), then hangs up on the ClientHello.
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => {
      socket.write("S");
      socket.once("data", () => socket.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const client = new Client({ host: "127.0.0.1", port, user: "t", password: "t", ssl: { rejectUnauthorized: true } });
  client.on("error", () => undefined);
  try {
    await assert.rejects(client.connect(), (error) => isTransientDbError(error));
  } finally {
    server.close();
  }
});

test("a rejected certificate is not treated as transient", () => {
  assert.equal(isTransientDbError(new Error("self-signed certificate in certificate chain")), false);
});

const SKIPPED_DIRECTORIES = new Set(["node_modules", "generated", "__tests__", ".next"]);

const listSources = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : listSources(path);
    return /\.(?:ts|tsx|mjs|cjs|js)$/.test(entry.name) ? [path] : [];
  });

test("no code opens its own database connection without databaseConnection()", () => {
  const constructions = ["lib", "app", "scripts", "prisma"].flatMap((directory) =>
    listSources(join(REPO_ROOT, directory)).flatMap((path) => {
      const source = readFileSync(path, "utf8");
      if (!/from ["'](?:pg|@prisma\/adapter-pg|(?:@\/lib|\.{1,2}(?:\/lib)?)\/db-pool)["']/.test(source)) return [];
      return [...source.matchAll(/new (?:pg\.)?(?:Pool|Client|PrismaPg|FluidPrismaPg)\(/g)].map((match) => ({
        file: relative(REPO_ROOT, path),
        secured: source.slice(match.index, match.index + 120).includes("databaseConnection("),
      }));
    }),
  );
  assert.ok(constructions.length >= 34, `found only ${constructions.length} clients; is the scan still looking in the right place?`);
  assert.deepEqual(constructions.filter((item) => !item.secured).map((item) => item.file), []);
});
