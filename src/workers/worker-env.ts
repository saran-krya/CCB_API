/**
 * Imported FIRST by every worker entry point, before anything reads the configuration.
 *
 * A worker process must never change the database schema: only the web API process synchronises (a developer machine) or runs migrations (every other
 * environment). Setting these in the PROCESS environment beats whatever the env file says (the environment wins over the file), so a developer machine where the
 * API synchronises the schema cannot make a second process — the worker — race it, and a deployed worker never runs a migration of its own.
 */
process.env.DB_SYNCHRONIZE = 'false';
process.env.DB_MIGRATIONS_RUN = 'false';

export {};
