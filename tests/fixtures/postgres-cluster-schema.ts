import postgres from "postgres"
import { migrateClusterDatabase } from "../../scripts/cluster-postgres/migrate"

export async function prepareClusterSchema(url: string): Promise<void> {
  const db = postgres(url, { max: 1, onnotice: () => {} })
  try {
    await migrateClusterDatabase(db)
  } finally {
    await db.end()
  }
}
