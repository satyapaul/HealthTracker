/**
 * Shared fixture for the Stage 1 adapter integration tests: one admin, two
 * doctors (doctor1 primary of patient A and assigned; doctor2 unrelated) and two
 * patients with a login each. Seeded and removed with the superuser pool; all
 * ids are random so runs never collide.
 */
import { randomUUID } from 'node:crypto';
import type { Pool } from '@postopcare/common';
export interface World {
  run: string;
  adminUser: string;
  doctor1: string;
  doctor2: string;
  patientUserA: string;
  patientUserB: string;
  patientA: string;
  patientB: string;
}
export type Principal = { userId: string; role: string; patientId?: string };
export function principals(w: World) {
  return {
    admin: (): Principal => ({ userId: w.adminUser, role: 'admin' }),
    doctor1: (): Principal => ({ userId: w.doctor1, role: 'doctor' }),
    doctor2: (): Principal => ({ userId: w.doctor2, role: 'doctor' }),
    patientA: (): Principal => ({
      userId: w.patientUserA,
      role: 'patient',
      patientId: w.patientA,
    }),
    patientB: (): Principal => ({
      userId: w.patientUserB,
      role: 'patient',
      patientId: w.patientB,
    }),
  };
}
export async function seedWorld(admin: Pool, tag: string): Promise<World> {
  const w: World = {
    run: `${tag}-${randomUUID().slice(0, 8)}`,
    adminUser: randomUUID(),
    doctor1: randomUUID(),
    doctor2: randomUUID(),
    patientUserA: randomUUID(),
    patientUserB: randomUUID(),
    patientA: randomUUID(),
    patientB: randomUUID(),
  };
  const users: [string, string, string][] = [
    [w.adminUser, 'admin', 'IT Admin'],
    [w.doctor1, 'doctor', 'IT Doctor 1'],
    [w.doctor2, 'doctor', 'IT Doctor 2'],
    [w.patientUserA, 'patient', 'IT PU A'],
    [w.patientUserB, 'patient', 'IT PU B'],
  ];
  for (const [id, role, name] of users) {
    await admin.query(
      `INSERT INTO users (id, role, display_name, email, status) VALUES ($1,$2,$3,$4,'active')`,
      [id, role, name, `${id}@${tag}-it.invalid`]
    );
  }
  await admin.query(
    `INSERT INTO patients (id, name, max_id, primary_doctor_id) VALUES
       ($1,'IT Pat A',$3,$5), ($2,'IT Pat B',$4,NULL)`,
    [w.patientA, w.patientB, `${w.run}-A`, `${w.run}-B`, w.doctor1]
  );
  await admin.query(
    `UPDATE users SET linked_patient_id = CASE id WHEN $1 THEN $3::uuid ELSE $4::uuid END
      WHERE id IN ($1, $2)`,
    [w.patientUserA, w.patientUserB, w.patientA, w.patientB]
  );
  await admin.query(
    `INSERT INTO doctor_patient_assignments (doctor_id, patient_id, assigned_by) VALUES ($1,$2,$3)`,
    [w.doctor1, w.patientA, w.adminUser]
  );
  return w;
}
export async function cleanWorld(admin: Pool, w: World): Promise<void> {
  // Cascades remove threads, messages, rows, milestones, reminders, assignments.
  await admin.query('DELETE FROM patients WHERE id = ANY($1)', [[w.patientA, w.patientB]]);
  await admin.query('DELETE FROM notifications WHERE user_id = ANY($1)', [
    [w.adminUser, w.doctor1, w.doctor2, w.patientUserA, w.patientUserB],
  ]);
  await admin.query('DELETE FROM users WHERE id = ANY($1)', [
    [w.adminUser, w.doctor1, w.doctor2, w.patientUserA, w.patientUserB],
  ]);
}
export async function callHandler(
  h: (e: unknown) => Promise<{ statusCode: number; body: string }>,
  method: string,
  path: string,
  principal: Principal,
  body?: unknown,
  query?: Record<string, string>
) {
  const res = await h({
    httpMethod: method,
    path,
    headers: {},
    body: body === undefined ? null : JSON.stringify(body),
    queryStringParameters: query,
    requestContext: { authorizer: { lambda: { ...principal } } },
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json = JSON.parse(res.body) as Record<string, any>;
  return { status: res.statusCode, json };
}
