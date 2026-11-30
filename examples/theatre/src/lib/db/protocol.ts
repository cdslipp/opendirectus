/** What the main thread asks the SQLite worker */
export type Request = { id: number; kind: 'exec' | 'all'; sql: string; params: unknown[] };

/** How the worker answers a request */
export type Response = { id: number; rows: Record<string, unknown>[] } | { id: number; error: string };

/** Where the database lives: OPFS survives a reload, memory does not */
export type Storage = { kind: 'opfs' } | { kind: 'memory'; reason: string };

/** Sent once, when the database is open */
export type Ready = { ready: Storage };
