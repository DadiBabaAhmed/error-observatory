import pg from 'pg';
import { config } from './config.js';
import { logger } from './observability/index.js';
import { CorrelatedClient } from './observability/sql-comment.js';

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  // Contract B item 4: shows up as application_name in the PostgreSQL JSON log.
  application_name: config.logComponent,
  // Contract B item 3: every query carries /* request_id=<uuid> */.
  Client: CorrelatedClient,
  max: 10,
});

// An idle client losing its connection (database restart) emits 'error' on the pool;
// without a listener Node would crash the whole API.
pool.on('error', (error) => {
  logger.error('Idle PostgreSQL connection failed', { error });
});

export type QueryFn = <Row extends pg.QueryResultRow>(
  text: string,
  values?: unknown[],
) => Promise<pg.QueryResult<Row>>;

export const query: QueryFn = (text, values) => pool.query(text, values);
