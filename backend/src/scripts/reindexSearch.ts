// Rebuilds the Elasticsearch index from Postgres. Run with: npm run es:reindex
import { prisma } from "../lib/prisma.js";
import { ensureSearchIndex, reindexAll } from "../services/searchIndex.js";

await ensureSearchIndex();
console.log(`Indexed ${await reindexAll()} emails`);
await prisma.$disconnect();
