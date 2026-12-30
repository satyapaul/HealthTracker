/**
 * Idempotent local seed for the real stack. Uses the PG_ADMIN_URL superuser
 * connection (seed only; the server itself runs as postopcare_app). Every insert
 * is ON CONFLICT DO NOTHING / WHERE NOT EXISTS, so running it twice changes
 * nothing. Fixed ids and phones are documented in docs/local-stack.md.
 *
 * Local development data only: fictitious names, reserved test phone numbers.
 */
import { createPool, type Pool } from '@postopcare/common';
export const SEED = {
  adminUserId: '00000000-0000-4000-8000-000000000101',
  doctorUserId: '00000000-0000-4000-8000-000000000102',
  patientUserId: '00000000-0000-4000-8000-000000000103',
  patientId: '00000000-0000-4000-8000-000000000201',
  hospitalAId: '00000000-0000-4000-8000-000000000301',
  hospitalBId: '00000000-0000-4000-8000-000000000302',
  phones: {
    admin: '+919999900101',
    doctor: '+919999900102',
    patient: '+919999900103',
  },
  maxId: 'LOCAL-0001',
} as const;
/** The well-known system admin seeded by V8. */
const SYSTEM_USER_ID = '00000000-0000-0000-0000-000000000001';
export async function runSeed(pool: Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const users: [string, string, string, string][] = [
      [SEED.adminUserId, 'admin', 'Local Admin', SEED.phones.admin],
      [SEED.doctorUserId, 'doctor', 'Dr Local Primary', SEED.phones.doctor],
    ];
    for (const [id, role, name, phone] of users) {
      await client.query(
        `INSERT INTO users (id, role, display_name, phone_number, status)
         VALUES ($1, $2, $3, $4, 'active') ON CONFLICT (id) DO NOTHING`,
        [id, role, name, phone]
      );
      await client.query(
        `INSERT INTO auth_identities (user_id, provider, provider_subject)
         VALUES ($1, 'sms', $2) ON CONFLICT (provider, provider_subject) DO NOTHING`,
        [id, phone]
      );
    }
    const hospitals: [string, string, string, string, string][] = [
      [SEED.hospitalAId, 'LOCALGEN', 'Local General Hospital', 'general', 'Chennai'],
      [SEED.hospitalBId, 'LOCALSPC', 'Local Specialty Centre', 'specialty', 'Mumbai'],
    ];
    for (const [id, code, name, type, city] of hospitals) {
      await client.query(
        `INSERT INTO hospitals (id, hospital_code, hospital_name, hospital_type,
                                address_line1, city, country, status, created_by)
         VALUES ($1, $2, $3, $4::hospital_type, '1 Test Road', $5, 'IN', 'active', $6)
         ON CONFLICT (hospital_code) DO NOTHING`,
        [id, code, name, type, city, SYSTEM_USER_ID]
      );
    }
    await client.query(
      `INSERT INTO hospital_doctor_affiliations
         (doctor_id, hospital_id, role_at_hospital, is_primary, status, granted_by)
       SELECT $1, h.id, 'Consultant', h.hospital_code = 'LOCALGEN', 'active', $2
         FROM hospitals h WHERE h.hospital_code IN ('LOCALGEN', 'LOCALSPC')
       ON CONFLICT (doctor_id, hospital_id) DO NOTHING`,
      [SEED.doctorUserId, SEED.adminUserId]
    );
    await client.query(
      `INSERT INTO patients (id, name, max_id, primary_doctor_id)
       VALUES ($1, 'Local Patient', $2, $3) ON CONFLICT (id) DO NOTHING`,
      [SEED.patientId, SEED.maxId, SEED.doctorUserId]
    );
    await client.query(
      `INSERT INTO users (id, role, display_name, phone_number, status, linked_patient_id)
       VALUES ($1, 'patient', 'Local Patient', $2, 'active', $3) ON CONFLICT (id) DO NOTHING`,
      [SEED.patientUserId, SEED.phones.patient, SEED.patientId]
    );
    await client.query(
      `INSERT INTO auth_identities (user_id, provider, provider_subject)
       VALUES ($1, 'sms', $2) ON CONFLICT (provider, provider_subject) DO NOTHING`,
      [SEED.patientUserId, SEED.phones.patient]
    );
    await client.query(
      `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by)
       SELECT $1, $2, $3
        WHERE NOT EXISTS (SELECT 1 FROM doctor_patient_assignments
                           WHERE doctor_id = $1 AND patient_id = $2)`,
      [SEED.doctorUserId, SEED.patientId, SEED.adminUserId]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
async function main(): Promise<void> {
  const url =
    process.env.PG_ADMIN_URL ??
    'postgres://postopcare_master:local-dev-only@localhost:5432/postopcare';
  const pool = createPool({ connectionString: url, max: 1 });
  try {
    await runSeed(pool);
    console.log('[seed] ok');
  } finally {
    await pool.end();
  }
}
if (require.main === module) {
  main().catch((err: unknown) => {
    console.error('[seed] failed:', (err as Error).message);
    process.exit(1);
  });
}
