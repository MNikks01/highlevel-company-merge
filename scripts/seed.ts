/** Seeds the sandbox. Usage: npm run seed -- [locationId=loc_demo] [companies=10000] [duplicateRate=0.1] */
import { loadConfig } from '../src/config.js';
import { createDb } from '../src/db/index.js';
import { migrate } from '../src/db/migrate.js';
import { seedSandbox } from '../src/sandbox/seed.js';

const [locationId = 'loc_demo', companies = '10000', duplicateRate = '0.1'] = process.argv.slice(2);
const db = createDb(loadConfig().DATABASE_URL);
await migrate(db);
const { truePairs, ...summary } = await seedSandbox(db, { locationId, companies: Number(companies), duplicateRate: Number(duplicateRate) });
console.log({ locationId, ...summary, truePairs: truePairs.length });
await db.close();
