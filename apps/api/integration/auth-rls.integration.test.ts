/**
 * Auth tables RLS + SECURITY DEFINER functions (open item 3, V17) against a REAL
 * PostgreSQL 16, connected as `postopcare_app`. Fixtures are seeded as the
 * superuser and removed afterwards.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { withRlsTransaction, type Pool } from '@postopcare/common';
import { makeAdminPool, makeAppPool, rows } from './db';
const run = randomUUID().slice(0, 8);
const id = { a: randomUUID(), b: randomUUID(), ident: randomUUID(), chal: randomUUID() };
const emailA = `auth-rls-a-${run}@example.test`;
const emailB = `auth-rls-b-${run}@example.test`;
const phoneB = `+9199${run.replace(/\D/g, '1').padEnd(8, '1').slice(0, 8)}`;
let admin: Pool;
let app: Pool;
const asA = { userId: id.a, role: 'doctor' as const, patientId: null };
beforeAll(async () => {
  admin = makeAdminPool();
  app = makeAppPool();
  await admin.query(
    `INSERT INTO users (id, role, display_name, email, phone_number, status) VALUES
       ($1,'doctor','A',$3,NULL,'active'), ($2,'doctor','B',$4,$5,'active')`,
    [id.a, id.b, emailA, emailB, phoneB]
  );
  await admin.query(
    `INSERT INTO auth_identities (id, user_id, provider, provider_subject) VALUES ($1,$2,'sms',$3)`,
    [id.ident, id.b, phoneB]
  );
  await admin.query(
    `INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1,$2, now() + interval '1 day')`,
    [randomUUID(), id.b]
  );
  await admin.query(
    `INSERT INTO otp_challenges (id, phone_number, otp_hash, expires_at)
     VALUES ($1,$2,'$2b$04$secretsecretsecretsecretsecretsecretsecretsecretsecret', now() + interval '5 min')`,
    [id.chal, phoneB]
  );
});
afterAll(async () => {
  await admin.query('DELETE FROM otp_challenges WHERE id = $1', [id.chal]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [[id.a, id.b]]);
  await app.end();
  await admin.end();
});
describe('app role has no direct access to the auth tables', () => {
  it("SELECT * FROM users shows only the caller's own row", async () => {
    const r = await withRlsTransaction(app, asA, (c) =>
      c.query('SELECT id, phone_number FROM users')
    );
    expect(r.rows.map((x) => x.id)).toEqual([id.a]);
  });
  it("cannot read another user's phone/email by id", async () => {
    const r = await withRlsTransaction(app, asA, (c) =>
      c.query('SELECT phone_number, email FROM users WHERE id = $1', [id.b])
    );
    expect(r.rows).toEqual([]);
  });
  it('with no session context the app role sees no users at all', async () => {
    expect((await app.query('SELECT id FROM users')).rows).toEqual([]);
  });
  it('cannot read otp_challenges (otp_hash), auth_identities or auth_sessions', async () => {
    for (const sql of [
      'SELECT otp_hash FROM otp_challenges',
      'SELECT * FROM auth_identities',
      'SELECT * FROM auth_sessions',
    ]) {
      await expect(withRlsTransaction(app, asA, (c) => c.query(sql))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });
  it('cannot write the auth tables directly', async () => {
    for (const sql of [
      `UPDATE users SET role = 'admin' WHERE id = '${id.a}'`,
      `INSERT INTO users (id, role, display_name, email) VALUES (gen_random_uuid(),'admin','x','x@x.test')`,
      `DELETE FROM otp_challenges`,
      `UPDATE auth_sessions SET revoked_at = now()`,
    ]) {
      await expect(withRlsTransaction(app, asA, (c) => c.query(sql))).rejects.toMatchObject({
        code: '42501',
      });
    }
  });
  it('FORCE RLS is enabled on all four tables', async () => {
    const r = await rows<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      admin,
      `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE relname IN ('users','auth_identities','auth_sessions','otp_challenges')`
    );
    expect(r).toHaveLength(4);
    for (const t of r)
      expect([t.relname, t.relrowsecurity, t.relforcerowsecurity]).toEqual([t.relname, true, true]);
  });
});
describe('auth_* definer functions are narrow', () => {
  it('lookups are exact-key and return only the auth columns', async () => {
    const u = await app.query('SELECT * FROM auth_find_user_by_email($1)', [emailB.toUpperCase()]);
    expect(u.rows).toHaveLength(1);
    expect(Object.keys(u.rows[0]).sort()).toEqual([
      'display_name',
      'email',
      'id',
      'linked_patient_id',
      'phone_number',
      'role',
      'status',
    ]);
    const i = await app.query('SELECT * FROM auth_find_identity($1, $2)', ['sms', phoneB]);
    expect(Object.keys(i.rows[0]).sort()).toEqual([
      'id',
      'provider',
      'provider_subject',
      'user_id',
    ]);
    const o = await app.query('SELECT * FROM auth_otp_find($1)', [id.chal]);
    expect(o.rows[0].otp_hash).toMatch(/^\$2/);
    expect(
      (await app.query('SELECT * FROM auth_find_user_by_id($1)', [randomUUID()])).rows
    ).toEqual([]);
  });
  it('no function takes zero identifiers or returns a set larger than one exact match', async () => {
    const r = await rows<{ proname: string; nargs: number; retset: boolean }>(
      admin,
      `SELECT proname, pronargs AS nargs, proretset AS retset FROM pg_proc
        WHERE proname LIKE 'auth\\_%' AND pronamespace = 'public'::regnamespace`
    );
    expect(r.length).toBe(13); // V32 added auth_signup_user, V34 dropped auth_create_user
    for (const f of r) expect(f.nargs).toBeGreaterThan(0);
    // Every set-returning lookup filters on an exact key; none accepts a pattern/list argument.
    const argTypes = await rows<{ t: string }>(
      admin,
      `SELECT pg_get_function_identity_arguments(oid) AS t FROM pg_proc
        WHERE proname LIKE 'auth\\_%' AND pronamespace = 'public'::regnamespace`
    );
    for (const a of argTypes) expect(a.t).not.toMatch(/\[\]|like|pattern/i);
  });
  it('functions are SECURITY DEFINER with a pinned search_path and not executable by PUBLIC', async () => {
    const r = await rows<{
      proname: string;
      prosecdef: boolean;
      cfg: string[] | null;
      pub: boolean;
    }>(
      admin,
      `SELECT proname, prosecdef, proconfig AS cfg,
              has_function_privilege('public', oid, 'EXECUTE') AS pub
         FROM pg_proc WHERE proname LIKE 'auth\\_%' AND pronamespace = 'public'::regnamespace`
    );
    for (const f of r) {
      expect(f.prosecdef).toBe(true);
      expect(f.cfg?.join(',')).toContain('search_path=public, pg_temp');
      expect(f.pub).toBe(false);
    }
  });
  it('auth_create_user no longer exists; auth_signup_user creates a pending user', async () => {
    const gone = await rows<{ n: number }>(
      admin,
      `SELECT count(*)::int AS n FROM pg_proc
        WHERE proname = 'auth_create_user' AND pronamespace = 'public'::regnamespace`
    );
    expect(gone[0].n).toBe(0);
    await expect(
      app.query('SELECT * FROM auth_create_user($1, $2, $3, NULL)', [
        randomUUID(),
        'N',
        `auth-rls-gone-${run}@example.test`,
      ])
    ).rejects.toMatchObject({ code: '42883' });
    const newId = randomUUID();
    try {
      const r = await app.query('SELECT * FROM auth_signup_user($1, $2, $3, $4, NULL)', [
        newId,
        'patient',
        'N',
        `auth-rls-new-${run}@example.test`,
      ]);
      expect([r.rows[0].role, r.rows[0].status]).toEqual(['patient', 'pending_review']);
    } finally {
      await admin
        .query(
          'DELETE FROM patients WHERE id = (SELECT linked_patient_id FROM users WHERE id = $1)',
          [newId]
        )
        .catch(() => undefined);
      await admin.query('DELETE FROM users WHERE id = $1', [newId]).catch(() => undefined);
    }
  });
  it("auth_revoke_sessions refuses another user's id and works for the session user", async () => {
    await expect(
      withRlsTransaction(app, asA, (c) => c.query('SELECT auth_revoke_sessions($1, now())', [id.b]))
    ).rejects.toMatchObject({ code: '42501' });
    const r = await withRlsTransaction(app, asA, (c) =>
      c.query('SELECT auth_revoke_sessions($1, now()) AS n', [id.a])
    );
    expect(r.rows[0].n).toBe(0);
    const [s] = await rows<{ revoked_at: Date | null }>(
      admin,
      'SELECT revoked_at FROM auth_sessions WHERE user_id = $1',
      [id.b]
    );
    expect(s.revoked_at).toBeNull();
  });
});
