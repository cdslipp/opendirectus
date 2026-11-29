export type { SqlDriver } from './client/driver.js';
export { migrate, type MigrationReport } from './client/migrate.js';
export { type MigrationStep, planMigration } from './client/plan.js';
export { emitSqlite, sqliteType } from './emit-sqlite.js';
export { emitTypeScript, interfaceName, typeScriptType } from './emit-typescript.js';
export { generateFiles, type GeneratedFile, type GenerateResult } from './generate.js';
export { canonicalJson, hashSchema } from './hash.js';
export { projectSchema, readSyncTargets, TARGET_PATTERN } from './project.js';
export type * from './types.js';
