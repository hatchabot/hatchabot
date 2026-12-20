import type Database from 'better-sqlite3';
import { beginSchemaWork, copyBeforeSchemaSteps, type FolderRoom, type SchemaWork } from './schemaCopy.js';
import { checkSchemaVersion, effectiveSchemaVersion, type ReferenceSchema, type SchemaStanding, type SchemaStep } from './schemaVersion.js';

/** Validate the dump before any bootstrap SQL, and keep its header intact through the safety copy. */
export function prepareSchema(db: Database.Database, steps: readonly SchemaStep[], reference: ReferenceSchema,
  options: { beforeMigrate?: (db: Database.Database) => void; statfs?: FolderRoom }): { schema: SchemaStanding; work?: SchemaWork } {
  const schema = checkSchemaVersion(db, steps);
  options.beforeMigrate?.(db);
  const effective = schema.kind === 'behind' ? effectiveSchemaVersion(db, steps, reference) : schema.db;
  const work = beginSchemaWork(db, schema.kind === 'behind' ? steps : [], undefined, effective);
  try {
    if (work) copyBeforeSchemaSteps(db, steps, options, effective);
    if (effective > schema.db) db.transaction(() => {
      checkSchemaVersion(db, steps);
      const version = effectiveSchemaVersion(db, steps, reference);
      if (version !== effective) throw new Error('The schema changed during recovery. Restart Hatchabot to check the database again.');
      db.pragma(`user_version = ${version}`);
    }).immediate();
    return { schema, work };
  } catch (err) {
    work?.end();
    throw err;
  }
}
