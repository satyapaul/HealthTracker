import { expect, test, type Page } from '@playwright/test';

/**
 * Stage 1 end-to-end flow against the real stack (Postgres RLS + Redis, no AWS):
 * admin onboards a patient, patient submits + uploads, doctor reviews and
 * prescribes, patient sees the response, chat both ways, notifications.
 * Serial: each step depends on the previous one. Phone and record number are
 * unique per run so reruns against the same database do not collide.
 */
test.describe.configure({ mode: 'serial' });

const OTP = '424242';
const ADMIN_PHONE = '9999900101';
const DOCTOR_PHONE = '9999900102';
const suffix = String(Date.now()).slice(-8);
const patientPhone = `98${suffix}`; // 10 digits, entered after the +91 prefix
const patientName = `E2E Patient ${suffix}`;
const maxId = `E2E-${Date.now()}`;
const today = new Date().toISOString().slice(0, 10);
/** Click "View <name>" and assert the signed file response is a 200 PDF shown inline. */
async function openReport(page: Page, name: string) {
  const [res] = await Promise.all([
    page.waitForResponse((r) => r.url().includes('/local-files/view')),
    page.getByRole('button', { name: `View ${name}` }).click(),
  ]);
  expect(res.status()).toBe(200);
  expect(res.headers()['content-type']).toBe('application/pdf');
  expect(res.headers()['x-content-type-options']).toBe('nosniff');
  await expect(page.getByTitle(`Lab report: ${name}`)).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open in new tab' })).toBeVisible();
}
const replyNote = `E2E reply ${suffix}`;

let patientId = '';
let rowId = '';

async function login(page: Page, phone: string) {
  await page.goto('/#/welcome');
  await page.getByLabel('Enter Mobile Number').fill(phone);
  await page.getByRole('button', { name: 'Send OTP' }).click();
  await page.getByLabel('Verification code').fill(OTP);
  await page.getByRole('button', { name: /verify|continue|sign in/i }).click();
  await page.waitForURL(/#\/(app|doctor|admin)/);
}

/** Token from the SPA's own session store, for API calls that need no UI. */
async function sessionToken(page: Page): Promise<string> {
  const token = await page.evaluate(() => {
    for (let i = 0; i < localStorage.length; i++) {
      const v = localStorage.getItem(localStorage.key(i) as string) ?? '';
      try {
        const o = JSON.parse(v) as { sessionToken?: string; token?: string };
        if (o.sessionToken ?? o.token) return o.sessionToken ?? o.token ?? '';
      } catch {
        /* not JSON */
      }
    }
    return '';
  });
  expect(token).not.toBe('');
  return token;
}

test('admin onboards a patient', async ({ page }) => {
  await login(page, ADMIN_PHONE);
  await page.goto('/#/admin/onboard');
  await page.getByLabel('Full name').fill(patientName);
  await page.getByLabel('Age (years)').fill('45');
  await page.getByLabel('Hospital record number').fill(maxId);
  await page.getByLabel('Date of operation').fill('2024-01-15');
  await page.getByLabel('Diagnosis').fill('Liver transplant');
  await page.getByLabel('Histopathology').fill('Cirrhosis');
  await page.getByLabel('Anastomosis type').fill('Duct to duct');
  await page.getByLabel('Contact email').fill(`e2e-${suffix}@example.test`);
  await page.getByLabel('Patient phone (E.164)').fill(`+91${patientPhone}`);
  await page.getByLabel('Primary doctor').selectOption({ label: 'Dr Local Primary' });
  await page.getByRole('button', { name: 'Onboard patient' }).click();
  await expect(page.getByRole('status')).toContainText('Patient onboarded');
});

test('patient signs in, submits a row and uploads a report', async ({ page, request }) => {
  await login(page, patientPhone);
  const token = await sessionToken(page);
  const headers = { Authorization: `Bearer ${token}` };

  const me = await request.get('/auth/me', { headers });
  expect(me.ok()).toBeTruthy();
  patientId = (await me.json()).data.linkedPatientId;
  expect(patientId).toBeTruthy();

  const hospitals = await request.get(`/hospitals?forPatient=${patientId}`, { headers });
  expect(hospitals.ok()).toBeTruthy();
  const hospitalId = (await hospitals.json()).data.hospitals[0].id;

  const draft = await request.post('/followup/rows', {
    headers,
    data: {
      ppDate: today,
      engagementHospitalId: hospitalId,
      labValues: { hb: 12.5, creatinine: 1.1 },
      drugLevels: { tac_level: 6.2 },
      patientReportedDoses: { pred: '5' },
      weightKg: 70,
      notes: 'Feeling well',
    },
  });
  expect(draft.ok()).toBeTruthy();
  rowId = (await draft.json()).data.id;

  await page.goto(`/#/app/rows/${rowId}/upload`);
  await page.locator('#report-files').setInputFiles({
    name: 'lab-report.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('%PDF-1.4\n%e2e test report\n%%EOF\n'),
  });
  await page.getByRole('button', { name: 'Upload' }).click();
  await expect(page.getByLabel('Uploaded reports')).toContainText('lab-report.pdf');
  // The scan runs asynchronously; once clean the patient can open their own upload.
  await expect(page.getByLabel('Uploaded reports')).toContainText('Scan clean', {
    timeout: 30_000,
  });
  await openReport(page, 'lab-report.pdf');

  const submit = await request.put(`/followup/rows/${rowId}/submit`, { headers });
  expect(submit.ok()).toBeTruthy();
  expect((await submit.json()).data.status).toBe('pending');
});

test('doctor reviews the row, prescribes and replies; notification shown', async ({ page }) => {
  await login(page, DOCTOR_PHONE);
  await page.goto(`/#/doctor/patients/${patientId}/rows/${rowId}`);
  await expect(page.getByRole('heading', { name: /Update Post-Op Orders/ })).toBeVisible();
  // The patient's scanned report opens in the in-app viewer.
  await openReport(page, 'lab-report.pdf');
  await page.getByLabel('Prednisolone').fill('7.5');
  await page.getByLabel('Reason for dose change').fill('Rejection prophylaxis');
  await page.getByLabel('Clinical notes').fill(replyNote);
  await page.getByRole('button', { name: 'Send reply' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Reply sent' })).toBeVisible();

  // The submission created an in-app notification for the doctor.
  await page.goto('/#/doctor');
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(
    page.getByRole('list', { name: 'Notifications' }).getByRole('listitem').first()
  ).toBeVisible();
});

test('patient sees the response, dose change and notification', async ({ page }) => {
  await login(page, patientPhone);
  await page.goto(`/#/app/rows/${rowId}/response`);
  await expect(page.getByText(replyNote)).toBeVisible();
  await expect(page.getByText('7.5').first()).toBeVisible();

  await page.goto('/#/app/home');
  await page.getByRole('button', { name: /^Notifications/ }).click();
  await expect(
    page.getByRole('list', { name: 'Notifications' }).getByRole('listitem').first()
  ).toBeVisible();
});

test('patient and doctor exchange chat messages', async ({ browser }) => {
  const patientCtx = await browser.newContext();
  const doctorCtx = await browser.newContext();
  const patient = await patientCtx.newPage();
  const doctor = await doctorCtx.newPage();
  const toDoctor = `Question from patient ${suffix}`;
  const toPatient = `Answer from doctor ${suffix}`;

  await login(patient, patientPhone);
  await patient.goto('/#/app/chat');
  await patient.getByLabel('Message', { exact: true }).fill(toDoctor);
  await patient.getByRole('button', { name: 'Send' }).click();
  await expect(patient.getByLabel('Messages')).toContainText(toDoctor);

  await login(doctor, DOCTOR_PHONE);
  await doctor.goto('/#/doctor/chat');
  await doctor.getByLabel('Patient').selectOption({ label: patientName });
  await expect(doctor.getByLabel('Messages')).toContainText(toDoctor);
  await doctor.getByLabel('Message', { exact: true }).fill(toPatient);
  await doctor.getByRole('button', { name: 'Send' }).click();

  await expect(patient.getByLabel('Messages')).toContainText(toPatient, { timeout: 15_000 });
  await patientCtx.close();
  await doctorCtx.close();
});
