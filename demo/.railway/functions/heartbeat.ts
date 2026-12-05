// Source of the `heartbeat` cron function: records that it ran, then exits.
import { SQL } from "bun";

const sql = new SQL(process.env.DATABASE_URL!);
const [row] = await sql`
  insert into heartbeats (source) values (${process.env.RAILWAY_SERVICE_NAME ?? "heartbeat"})
  returning id, at
`;
console.log(`heartbeat #${row.id} at ${row.at.toISOString()}`);
await sql.close();
