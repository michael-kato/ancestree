import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export function database({ legacy = false } = {}) {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  const migrations = readdirSync(new URL('../migrations/', import.meta.url)).sort();
  for (const file of migrations.filter((name) => !legacy || name < '0003')) {
    sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }
  let batchQueue = Promise.resolve();
  const db = {
    sqlite,
    prepare(sql) {
      return {
        values: [],
        bind(...values) { this.values = values; return this; },
        _allSync() { return { results: sqlite.prepare(sql).all(...this.values) }; },
        async first() { return sqlite.prepare(sql).get(...this.values) || null; },
        async all() { return this._allSync(); },
        async run() { return sqlite.prepare(sql).run(...this.values); },
      };
    },
    batch(statements) {
      const run = batchQueue.then(async () => {
        sqlite.exec('BEGIN');
        try {
          const results = [];
          for (const statement of statements) {
            results.push(typeof statement._allSync === 'function' ? statement._allSync() : await statement.all());
          }
          sqlite.exec('COMMIT');
          return results;
        } catch (error) {
          sqlite.exec('ROLLBACK');
          throw error;
        }
      });
      batchQueue = run.then(() => {}, () => {});
      return run;
    },
  };
  return db;
}

export async function register(db, id) {
  db.sqlite.prepare('INSERT INTO users (id, email, name, created_at) VALUES (?, ?, ?, 0)').run(id, `${id}@example.com`, id);
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id))).toString('hex');
  db.sqlite.prepare('INSERT INTO session (token_hash, user_id, expires_at) VALUES (?, ?, ?)').run(hash, id, Date.now() + 60000);
}
