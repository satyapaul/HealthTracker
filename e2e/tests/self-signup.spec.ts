import { expect, test, type Locator, type Page } from '@playwright/test';
/**
 * Self-onboarding end-to-end journeys against the real stack (Postgres RLS +
 * Redis, no AWS). A: patient signs up, is approved, finds and connects to the
 * seeded doctor, submits a row. B: doctor signs up, is approved, a patient
 * connects to them, the doctor sees that patient. C: reject with a reason,
 * the applicant sees it, edits and re-applies, admin approves.
 * Serial; phones and names are unique per run so reruns do not collide.
 */
test.describe.configure({ mode: 'serial' });
const OTP = '424242';
const ADMIN_PHONE = '9999900101';
const SEEDED_DOCTOR = 'Dr Local Primary';
const run = Date.now();
const suffix = String(run).slice(-8);
const phones = {
  a: `97${suffix}`,
  b: `96${suffix}`,
  doc: `95${suffix}`,
  c: `94${suffix}`,
  vp: `93${suffix}`,
  vd: `92${suffix}`,
};
const names = {
  a: `E2E Applicant A ${suffix}`,
  b: `E2E Applicant B ${suffix}`,
  c: `E2E Applicant C ${suffix}`,
  doc: `Dr E2E Signup ${suffix}`,
  vp: `E2E Virtual Patient ${suffix}`,
  vd: `Dr E2E Virtual ${suffix}`,
};
const VIRTUAL_LABEL = 'Virtual / Remote Consultation (no physical hospital)';
const VIRTUAL_ID = '00000000-0000-0000-0000-000000000000';
const today = new Date().toISOString().slice(0, 10);
const rejectReason = `Please correct the operation date ${suffix}`;

async function requestOtp(page: Page, phone: string) {
  await page.goto('/#/welcome');
  await page.getByLabel('Enter Mobile Number').fill(phone);
}
async function verify(page: Page) {
  await page.getByLabel('Verification code').fill(OTP);
  await page.getByRole('button', { name: /verify|continue|sign in/i }).click();
}
/** First login of a new phone, with the sign-up role chosen in the UI. */
async function signUp(page: Page, phone: string, role: 'patient' | 'doctor') {
  await requestOtp(page, phone);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page
    .getByRole('button', { name: role === 'patient' ? 'Sign up as Patient' : 'Sign up as Doctor' })
    .click();
  await page.getByRole('button', { name: 'Send OTP' }).click();
  await verify(page);
  await page.waitForURL(/#\/application/);
}
async function login(page: Page, phone: string, home: RegExp) {
  await requestOtp(page, phone);
  await page.getByRole('button', { name: 'Send OTP' }).click();
  await verify(page);
  await page.waitForURL(home);
}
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
/** Pick a hospital option: the pinned Virtual Hospital, or the first physical one. */
async function pickHospital(page: Page, select: Locator, virtual: boolean) {
  await expect(select.locator('option')).not.toHaveCount(1);
  if (virtual) {
    await expect(select.locator('option').nth(1)).toHaveText(VIRTUAL_LABEL);
    await select.selectOption({ label: VIRTUAL_LABEL });
  } else {
    await select.selectOption({ index: 2 });
  }
}
async function fillPatientProfile(page: Page, name: string, maxId: string, virtual = false) {
  await page.getByLabel('Full name').fill(name);
  await page.getByLabel('Age (years)').fill('41');
  await page.getByLabel('MAX ID').fill(maxId);
  await page.getByLabel('Date of operation').fill('2024-02-10');
  await page.getByLabel('Diagnosis').fill('Liver transplant');
  await page.getByLabel('Histopathology').fill('Cirrhosis');
  await page.getByLabel('Anastomosis type').fill('Duct to duct');
  await pickHospital(page, page.getByLabel('Hospital of operation'), virtual);
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByRole('status')).toContainText('Your details were saved');
}
async function patientSignUpWithProfile(
  page: Page,
  phone: string,
  name: string,
  tag: string,
  virtual = false
) {
  await signUp(page, phone, 'patient');
  await expect(page.getByText('Your application is under review')).toBeVisible();
  await fillPatientProfile(page, name, `E2E-S-${tag}-${run}`, virtual);
}
/** Admin console: open the queue and return the card of one applicant. */
async function openReviewCard(page: Page, name: string, tab: 'Pending' | 'Rejected' = 'Pending') {
  await page.goto('/#/admin/review');
  await page.getByRole('tab', { name: tab }).click();
  const card = page
    .getByText(name, { exact: false })
    .first()
    .locator('xpath=ancestor::*[.//button][1]');
  await expect(card).toBeVisible();
  return card;
}
async function adminApprove(page: Page, name: string) {
  await login(page, ADMIN_PHONE, /#\/admin/);
  const card = await openReviewCard(page, name);
  await card.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText(name)).toHaveCount(0);
}

test('A1: patient signs up and stays blocked while pending', async ({ page, request }) => {
  await patientSignUpWithProfile(page, phones.a, names.a, 'A');
  const token = await sessionToken(page);
  const rows = await request.get('/followup/rows', {
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(rows.status()).toBe(403);
});
test('A2: admin approves the patient', async ({ page }) => {
  await adminApprove(page, names.a);
});
test('A3: patient finds the seeded doctor, connects and submits a row', async ({
  page,
  request,
}) => {
  await login(page, phones.a, /#\/app/);
  await page.goto('/#/app/find-doctor');
  await page.getByLabel("Doctor's name").fill(SEEDED_DOCTOR);
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('button', { name: 'Connect' }).first().click();
  await expect(page.getByRole('status')).toContainText('You are connected to your doctor');

  const headers = { Authorization: `Bearer ${await sessionToken(page)}` };
  const me = await request.get('/auth/me', { headers });
  const patientId = (await me.json()).data.linkedPatientId;
  const hospitals = await request.get(`/hospitals?forPatient=${patientId}`, { headers });
  const hospitalId = (await hospitals.json()).data.hospitals[0].id;
  const draft = await request.post('/followup/rows', {
    headers,
    data: {
      ppDate: today,
      engagementHospitalId: hospitalId,
      labValues: { hb: 12.1 },
      drugLevels: { tac_level: 5.8 },
      patientReportedDoses: { pred: '5' },
      weightKg: 68,
    },
  });
  expect(draft.ok()).toBeTruthy();
  const rowId = (await draft.json()).data.id;
  const submit = await request.put(`/followup/rows/${rowId}/submit`, { headers });
  expect(submit.ok()).toBeTruthy();
  expect((await submit.json()).data.status).toBe('pending');
});

test('B1: doctor signs up and submits an application', async ({ page }) => {
  await signUp(page, phones.doc, 'doctor');
  await page.getByLabel('Display name').fill(names.doc);
  await pickHospital(page, page.locator('select'), false);
  await page.getByLabel('Role at hospital').fill('Transplant hepatologist');
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByRole('status')).toContainText('Your details were saved');
});
test('B2: a second patient signs up, admin approves both', async ({ page, browser }) => {
  await patientSignUpWithProfile(page, phones.b, names.b, 'B');
  const admin = await browser.newPage();
  await adminApprove(admin, names.doc);
  await adminApprove(admin, names.b);
  await admin.close();
});
test('B3: patient connects to the new doctor, doctor sees the patient', async ({
  page,
  browser,
}) => {
  await login(page, phones.b, /#\/app/);
  await page.goto('/#/app/find-doctor');
  await page.getByLabel("Doctor's name").fill(names.doc);
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('button', { name: 'Connect' }).first().click();
  await expect(page.getByRole('status')).toContainText('You are connected to your doctor');

  const doctor = await browser.newPage();
  await login(doctor, phones.doc, /#\/doctor/);
  await expect(doctor.getByText(names.b).first()).toBeVisible();
  await doctor.close();
});

test('C: reject with a reason, applicant edits and re-applies, admin approves', async ({
  page,
  browser,
}) => {
  await patientSignUpWithProfile(page, phones.c, names.c, 'C');
  const admin = await browser.newPage();
  await login(admin, ADMIN_PHONE, /#\/admin/);
  const card = await openReviewCard(admin, names.c);
  await card.getByRole('button', { name: 'Reject' }).click();
  await admin.getByLabel('Reason for rejection').fill(rejectReason);
  await admin.getByRole('button', { name: 'Confirm rejection' }).click();
  await expect(admin.getByText(names.c)).toHaveCount(0);

  const applicant = await browser.newPage();
  await login(applicant, phones.c, /#\/application/);
  await expect(applicant.getByTestId('rejection-reason')).toContainText(rejectReason);
  await applicant.getByLabel('Diagnosis').fill('Liver transplant, corrected');
  await applicant.getByRole('button', { name: 'Re-apply' }).click();
  await expect(applicant.getByText('Your application is under review')).toBeVisible();
  await applicant.close();

  await admin.reload();
  const again = await openReviewCard(admin, names.c);
  await again.getByRole('button', { name: 'Approve' }).click();
  await expect(admin.getByText(names.c)).toHaveCount(0);
  await admin.close();

  await login(page, phones.c, /#\/app/);
});
test('D1: sign-in screen has no role choice; Sign up as Doctor makes a doctor', async ({
  page,
  request,
}) => {
  await page.goto('/#/welcome');
  await expect(page.getByRole('radio')).toHaveCount(0);
  await expect(page.getByText(/I am a (patient|doctor)/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Sign up as/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Create account' }).click();
  await expect(page.getByRole('button', { name: 'Sign up as Patient' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign up as Doctor' })).toBeVisible();
  // Virtual Hospital doctor signs up.
  await signUp(page, phones.vd, 'doctor');
  const me = await request.get('/auth/me', {
    headers: { Authorization: `Bearer ${await sessionToken(page)}` },
  });
  expect((await me.json()).data.role).toBe('doctor');
  await page.getByLabel('Display name').fill(names.vd);
  await pickHospital(page, page.locator('select'), true);
  await page.getByRole('button', { name: 'Save details' }).click();
  await expect(page.getByRole('status')).toContainText('Your details were saved');
});
test('D2: Virtual Hospital patient signs up; admin approves patient and doctor', async ({
  page,
  browser,
}) => {
  await patientSignUpWithProfile(page, phones.vp, names.vp, 'V', true);
  const admin = await browser.newPage();
  await login(admin, ADMIN_PHONE, /#\/admin/);
  const card = await openReviewCard(admin, names.vd);
  await expect(card.getByText('Virtual', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: 'Approve' }).click();
  await expect(admin.getByText(names.vd)).toHaveCount(0);
  await adminApprove(admin, names.vp);
  await admin.close();
});
test('D3: patient finds the Virtual doctor, chats before any review, submits a row', async ({
  page,
  request,
}) => {
  await login(page, phones.vp, /#\/app/);
  await page.goto('/#/app/find-doctor');
  await page.getByLabel("Doctor's name").fill(names.vd);
  await page.getByRole('button', { name: 'Search' }).click();
  await page.getByRole('button', { name: 'Connect' }).first().click();
  await expect(page.getByRole('status')).toContainText('You are connected to your doctor');
  const note = `Hello doctor ${suffix}`;
  await page.goto('/#/app/chat');
  await page.getByLabel('Message', { exact: true }).fill(note);
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(page.getByLabel('Messages').getByText(note)).toBeVisible();
  await page.goto('/#/app/care-team');
  await expect(page.getByText(names.vd)).toBeVisible();
  const headers = { Authorization: `Bearer ${await sessionToken(page)}` };
  const draft = await request.post('/followup/rows', {
    headers,
    data: {
      ppDate: today,
      engagementHospitalId: VIRTUAL_ID,
      labValues: { hb: 11.8 },
      drugLevels: { tac_level: 6.1 },
      patientReportedDoses: { pred: '5' },
      weightKg: 70,
    },
  });
  expect(draft.ok()).toBeTruthy();
  const rowId = (await draft.json()).data.id;
  const submit = await request.put(`/followup/rows/${rowId}/submit`, { headers });
  expect(submit.ok()).toBeTruthy();
  expect((await submit.json()).data.status).toBe('pending');
});
