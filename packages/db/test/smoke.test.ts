import { describe, it, expect } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

describe('PGlite harness', () => {
  it('runs SQL with SKIP LOCKED support', async () => {
    const db = new PGlite();
    await db.exec('CREATE TABLE t (id int primary key, s text)');
    await db.exec("INSERT INTO t VALUES (1,'a'),(2,'b')");
    const r = await db.query<{ id: number }>('SELECT id FROM t WHERE s = $1 FOR UPDATE SKIP LOCKED', ['a']);
    expect(r.rows).toEqual([{ id: 1 }]);
    await db.close();
  });
});
