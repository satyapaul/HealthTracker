/** The real-stack seed is idempotent: a second run changes nothing. */
import { afterAll, describe, expect, it } from 'vitest';
import { SEED, runSeed } from '../realstack/seed';
import { makeAdminPool } from './db';
const admin = makeAdminPool();
afterAll(async () => {
  await admin.end();
});
async function snapshot() {
  const q = (sql: string) => admin.query<{ n: string }>(sql).then((r) => Number(r.rows[0].n));
  return {
    users: await q(`SELECT count(*) n FROM users`),
    identities: await q(`SELECT count(*) n FROM auth_identities`),
    hospitals: await q(`SELECT count(*) n FROM hospitals`),
    affiliations: await q(`SELECT count(*) n FROM hospital_doctor_affiliations`),
    patients: await q(`SELECT count(*) n FROM patients`),
    assignments: await q(`SELECT count(*) n FROM doctor_patient_assignments`),
  };
}
describe('real-stack seed', () => {
  it('is idempotent and links the seeded patient, doctor and admin', async () => {
    await runSeed(admin);
    const first = await snapshot();
    await runSeed(admin);
    expect(await snapshot()).toEqual(first);
    const linked = await admin.query(
      `SELECT 1 FROM users u JOIN patients p ON p.id = u.linked_patient_id
        WHERE u.id = $1 AND p.primary_doctor_id = $2`,
      [SEED.patientUserId, SEED.doctorUserId]
    );
    expect(linked.rowCount).toBe(1);
    const assigned = await admin.query(
      `SELECT 1 FROM doctor_patient_assignments WHERE doctor_id = $1 AND patient_id = $2`,
      [SEED.doctorUserId, SEED.patientId]
    );
    expect(assigned.rowCount).toBe(1);
  });
});
