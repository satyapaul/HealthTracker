import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import {
  caption,
  choose,
  cleanOutputs,
  click,
  keepDisplayAwake,
  pause,
  publish,
  record,
  step,
  type,
} from './recorder';
/**
 * Demo videos recorded from the real UI against the real local stack. Every
 * action goes through the UI; nothing is faked. Five standalone videos:
 *  - self-onboarding: patient and doctor sign up, admin approves / rejects with a
 *    reason, the rejected user fixes details and re-applies, admin approves.
 *  - connect-doctor: the approved patient finds the approved doctor by name and
 *    connects; the doctor, now active, sees the patient.
 *  - admin: doctor accounts, hospital registry (adds a hospital), admin-led patient onboarding.
 *  - patient: the admin-onboarded patient submits a row with a PDF, later sees the
 *    doctor's response, opens their own report, chats, Care Team, Profile.
 *  - doctor: reviews the row, opens the PDF, adjusts doses, replies, chats.
 * Order matters so the data flows. Videos made of several sessions are clips joined by publish().
 */
test.describe.configure({ mode: 'serial' });
const OTP = '424242';
const ADMIN_PHONE = '9999900101';
const DOCTOR_PHONE = '9999900102';
const suffix = String(Date.now()).slice(-8);
const tag = suffix.slice(-4);
const patientPhone = `98${suffix}`;
const patientName = `Demo Patient ${tag}`;
const maxId = `DEMO-${suffix}`;
const hospitalName = `Demo Community Hospital ${tag}`;
// Self-onboarding cast (fresh numbers per run).
const selfPatient = { phone: `97${suffix}`, name: `Asha Verma ${tag}` };
const rejectedPatient = { phone: `96${suffix}`, name: `Ravi Kumar ${tag}` };
const selfDoctor = { phone: `95${suffix}`, name: `Dr Meera Rao ${tag}` };
const rejectReason = 'Date of operation does not match the hospital record. Please correct it.';
const doctorName = `Dr Demo Physician ${tag}`;
const doctorReply = 'Levels look stable. Prednisolone adjusted; please repeat labs in 7 days.';
const clips: Record<string, string> = {};
const onboardingClips: string[] = [];
const onboardingAdminClips: string[] = [];
const connectClips: string[] = [];

/** A small but valid one-page PDF with readable text, so the in-app viewer shows something real. */
function labReportPdf(): Buffer {
  const text = 'Lab report - Hb 12.5 g/dL, Creatinine 1.1 mg/dL, Tacrolimus 6.2 ng/mL';
  const stream = `BT /F1 16 Tf 50 740 Td (${text}) Tj ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}
test.beforeAll(async ({ request }) => {
  cleanOutputs();
  // Clips stall for minutes when the macOS display sleeps; hold it awake for the run.
  keepDisplayAwake();
  // Warm the stack (first OTP send after start can stall for minutes on a loaded host),
  // so the first recorded clip does not show a long 'Sending...'. Seeded admin phone only.
  await request
    .post('/auth/otp/send', { data: { phone_number: `+91${ADMIN_PHONE}` }, timeout: 300_000 })
    .catch(() => undefined);
});
async function login(page: Page, phone: string, who: string) {
  await page.goto('/#/welcome');
  await step(page, `${who}: sign in with a mobile number`, 2200);
  await type(page, page.getByLabel('Enter Mobile Number'), phone);
  await click(page, page.getByRole('button', { name: 'Send OTP' }));
  await step(page, 'A one-time code is sent. (Local demo code, fixed value.)', 1500);
  await type(page, page.getByLabel('Verification code'), OTP);
  await click(page, page.getByRole('button', { name: /verify|continue|sign in/i }));
  await page.waitForURL(/#\/(app|doctor|admin|application)/);
  await caption(page, `${who}: signed in`);
  await pause(page, 1800);
}
/** First login of a new phone: Create account, pick 'Sign up as ...', enter the OTP. */
async function signUp(page: Page, phone: string, role: 'patient' | 'doctor', who: string) {
  await page.goto('/#/welcome');
  await step(page, `${who}: sign up with a mobile number`, 2000);
  await type(page, page.getByLabel('Enter Mobile Number'), phone, 30);
  await click(page, page.getByRole('button', { name: 'Create account' }));
  await click(
    page,
    page.getByRole('button', {
      name: role === 'patient' ? 'Sign up as Patient' : 'Sign up as Doctor',
    })
  );
  await click(page, page.getByRole('button', { name: 'Send OTP' }));
  await type(page, page.getByLabel('Verification code'), OTP, 30);
  await click(page, page.getByRole('button', { name: /verify|continue|sign in/i }));
  await page.waitForURL(/#\/application/);
  await pause(page, 1500);
}
async function fillPatientProfile(page: Page, name: string, record: string) {
  await type(page, page.getByLabel('Full name'), name, 30);
  await type(page, page.getByLabel('Age (years)'), '41', 30);
  await type(page, page.getByLabel('MAX ID'), record, 30);
  await type(page, page.getByLabel('Date of operation'), '2024-02-10', 30);
  await type(page, page.getByLabel('Diagnosis'), 'Liver transplant', 30);
  await type(page, page.getByLabel('Histopathology'), 'Cirrhosis', 30);
  await type(page, page.getByLabel('Anastomosis type'), 'Duct to duct', 30);
  await page.getByLabel('Hospital of operation').selectOption({ index: 1 });
  await click(page, page.getByRole('button', { name: 'Save details' }));
  await expect(page.getByRole('status')).toContainText('Your details were saved');
}
/** Admin console: the card of one applicant in the review queue. */
function reviewCard(page: Page, name: string) {
  return page.getByText(name, { exact: false }).first().locator('xpath=ancestor::*[.//button][1]');
}

/** Admin console is website-only: record it in a desktop window. Clip paths are tagged by name. */
const recordAdmin = (
  browser: Browser,
  name: string,
  fn: (page: Page) => Promise<void>
): Promise<string> => record(browser, name, fn, { desktop: true });
test('record self-onboarding: applicants sign up', async ({ browser }) => {
  onboardingClips.push(
    await record(browser, 'onb-doctor', async (page) => {
      await signUp(page, selfDoctor.phone, 'doctor', 'Doctor');
      await step(page, 'Doctors apply themselves: name, hospital and role', 1800);
      await type(page, page.getByLabel('Display name'), selfDoctor.name, 30);
      await choose(page, page.locator('select'), 'Local General Hospital');
      await type(page, page.getByLabel('Role at hospital'), 'Transplant hepatologist', 30);
      await click(page, page.getByRole('button', { name: 'Save details' }));
      await expect(page.getByRole('status')).toContainText('Your details were saved');
      await step(page, 'Pending: the doctor waits for the admin to approve the account', 3500);
      await caption(page, '');
    }),
    await record(browser, 'onb-patient', async (page) => {
      await signUp(page, selfPatient.phone, 'patient', 'Patient');
      await expect(page.getByText('Your application is under review')).toBeVisible();
      await step(page, 'Patients apply themselves. They are under review until approved.', 2500);
      await fillPatientProfile(page, selfPatient.name, `DEMO-S-${suffix}`);
      await step(page, 'Details saved. The admin can now review this application.', 3000);
      await caption(page, '');
    }),
    await record(browser, 'onb-patient-rejected', async (page) => {
      await signUp(page, rejectedPatient.phone, 'patient', 'A second patient');
      await fillPatientProfile(page, rejectedPatient.name, `DEMO-R-${suffix}`);
      await step(page, 'This application will be rejected by the admin (next clip)', 2500);
      await caption(page, '');
    })
  );
});
test('record self-onboarding: admin reviews', async ({ browser }) => {
  onboardingAdminClips.push(
    await recordAdmin(browser, 'onb-admin', async (page) => {
      await login(page, ADMIN_PHONE, 'Admin');
      await click(page, page.getByRole('link', { name: 'Review Queue' }));
      await step(page, 'Review queue: everyone waiting for approval, with their details');
      await caption(page, 'Approve the patient: they may now contact a doctor');
      await pause(page, 1500);
      await click(
        page,
        reviewCard(page, selfPatient.name).getByRole('button', { name: 'Approve' })
      );
      await expect(page.getByText(selfPatient.name)).toHaveCount(0);
      await step(page, 'Approve the doctor: no extra evidence needed, admins vet clinicians', 1500);
      await click(page, reviewCard(page, selfDoctor.name).getByRole('button', { name: 'Approve' }));
      await expect(page.getByText(selfDoctor.name)).toHaveCount(0);
      await step(page, 'Reject an application: the admin must give a reason', 1500);
      const card = reviewCard(page, rejectedPatient.name);
      await click(page, card.getByRole('button', { name: 'Reject' }));
      await type(page, page.getByLabel('Reason for rejection'), rejectReason, 30);
      await click(page, page.getByRole('button', { name: 'Confirm rejection' }));
      await expect(page.getByText(rejectedPatient.name)).toHaveCount(0);
      await click(page, page.getByRole('tab', { name: 'Rejected' }));
      await step(page, 'The rejection and its reason are kept on the Rejected tab', 3500);
      await caption(page, '');
    })
  );
});
test('record self-onboarding: re-apply and approval', async ({ browser }) => {
  onboardingClips.push(
    await record(browser, 'onb-reapply', async (page) => {
      await login(page, rejectedPatient.phone, 'Rejected patient');
      await expect(page.getByTestId('rejection-reason')).toContainText(rejectReason);
      await step(page, 'The applicant sees why they were rejected', 3500);
      await caption(page, 'They correct their details and re-apply');
      await type(page, page.getByLabel('Date of operation'), '2024-03-12', 30);
      await click(page, page.getByRole('button', { name: 'Re-apply' }));
      await expect(page.getByText('Your application is under review')).toBeVisible();
      await step(page, 'Re-submitted: back under review', 3000);
      await caption(page, '');
    })
  );
  onboardingAdminClips.push(
    await recordAdmin(browser, 'onb-admin2', async (page) => {
      await login(page, ADMIN_PHONE, 'Admin');
      await click(page, page.getByRole('link', { name: 'Review Queue' }));
      await step(page, 'The re-application is back in the queue');
      await click(
        page,
        reviewCard(page, rejectedPatient.name).getByRole('button', { name: 'Approve' })
      );
      await expect(page.getByText(rejectedPatient.name)).toHaveCount(0);
      await step(page, 'Approved this time', 2500);
      await caption(page, '');
    })
  );
});
test('record connect-doctor video', async ({ browser }) => {
  connectClips.push(
    await record(browser, 'onb-connect', async (page) => {
      await login(page, selfPatient.phone, 'Approved patient');
      await step(page, 'Approved: the patient can now find a doctor');
      await page.goto('/#/app/find-doctor');
      await step(page, 'Find your doctor: a plain search by name', 2000);
      await type(page, page.getByLabel("Doctor's name"), selfDoctor.name, 40);
      await click(page, page.getByRole('button', { name: 'Search' }));
      await step(page, 'Matching doctors and their hospitals', 2500);
      await click(page, page.getByRole('button', { name: 'Connect' }).first());
      await expect(page.getByRole('status')).toContainText('You are connected to your doctor');
      await step(page, 'Connected', 2500);
      await click(page, page.getByRole('link', { name: 'View your care team' }));
      await step(page, 'The doctor now appears on the patient\u2019s Care Team', 3500);
      await caption(page, '');
    }),
    await record(browser, 'onb-doctor-active', async (page) => {
      await login(page, selfDoctor.phone, 'Doctor');
      await step(page, 'The approved doctor is active and sees the patient who connected', 1500);
      await expect(page.getByText(selfPatient.name).first()).toBeVisible();
      await step(page, 'Dashboard: the connected patient', 3500);
      await caption(page, '');
    })
  );
});

test('record admin video', async ({ browser }) => {
  clips.admin = await recordAdmin(browser, 'admin', async (page) => {
    await login(page, ADMIN_PHONE, 'Admin');
    // Doctor accounts
    await click(page, page.getByRole('link', { name: 'Doctor Accounts' }));
    await step(page, 'Doctor Accounts: existing clinicians and a form to add new ones');
    await step(page, 'Create a new doctor account', 1200);
    await type(page, page.getByLabel('Full name'), doctorName);
    await type(page, page.getByLabel('Phone (E.164, e.g. +919999900000)'), `+9177${suffix}`);
    await type(page, page.getByLabel('Email (optional)'), `demo-${tag}@example.test`);
    await click(page, page.getByRole('button', { name: 'Create doctor' }));
    await expect(page.getByText(doctorName).first()).toBeVisible();
    await step(page, 'The new doctor appears in the list');
    // Hospital registry
    await click(page, page.getByRole('link', { name: 'Hospital Registry' }));
    await step(page, 'Hospital Registry: facilities patients can pick for each follow-up');
    await type(page, page.getByLabel('Hospital code'), `DEMO-${tag}`);
    await type(page, page.getByLabel('Hospital name'), hospitalName);
    await choose(page, page.getByLabel('Type'), 'general');
    await type(page, page.getByLabel('Address line 1'), '12 Park Road');
    await type(page, page.getByLabel('City'), 'Demo City');
    await type(page, page.getByLabel('Country'), 'India');
    await click(page, page.getByRole('button', { name: 'Add hospital' }));
    await expect(page.getByText(hospitalName)).toBeVisible();
    await step(page, 'The new hospital is in the registry and available to patients and doctors');
    const card = page
      .locator('div')
      .filter({ hasText: 'Local Specialty Centre' })
      .filter({ has: page.getByRole('button') })
      .last();
    await step(page, 'Existing hospitals can be deactivated and reactivated', 1200);
    await click(page, card.getByRole('button', { name: 'Deactivate' }));
    await expect(card.getByRole('button', { name: 'Activate' })).toBeVisible();
    await pause(page, 1800);
    await click(page, card.getByRole('button', { name: 'Activate' }));
    await expect(card.getByRole('button', { name: 'Deactivate' })).toBeVisible();
    await pause(page, 1500);
    // Onboard patient
    await click(page, page.getByRole('link', { name: 'Onboard Patient' }));
    await step(page, 'Onboard a patient: create the chart, link the phone, assign a doctor');
    await type(page, page.getByLabel('Full name'), patientName);
    await type(page, page.getByLabel('Age (years)'), '45');
    await type(page, page.getByLabel('Hospital record number'), maxId);
    await type(page, page.getByLabel('Date of operation'), '2024-01-15');
    await type(page, page.getByLabel('Diagnosis'), 'Liver transplant');
    await type(page, page.getByLabel('Histopathology'), 'Cirrhosis');
    await type(page, page.getByLabel('Anastomosis type'), 'Duct to duct');
    await type(page, page.getByLabel('Contact email'), `patient-${tag}@example.test`);
    await type(page, page.getByLabel('Patient phone (E.164)'), `+91${patientPhone}`);
    await choose(page, page.getByLabel('Primary doctor'), 'Dr Local Primary');
    await click(page, page.getByRole('button', { name: 'Onboard patient' }));
    await expect(page.getByRole('status')).toContainText('Patient onboarded');
    await step(page, 'Patient onboarded. They can now sign in with their phone.', 3500);
    await caption(page, '');
  });
});
test('record patient video, part 1 (submit)', async ({ browser }) => {
  clips.patientA = await record(browser, 'patient-a', async (page) => {
    await login(page, patientPhone, 'Patient');
    await step(page, 'Home: next follow-up due and the latest lab stats');
    await click(page, page.getByRole('link', { name: 'Chart' }).first());
    await step(page, 'Follow-Up History: dated submissions (none yet for a new patient)');
    await click(page, page.getByRole('button', { name: 'New Follow-Up' }).first());
    await step(page, 'Every follow-up is tied to a hospital: choose where this one belongs');
    await click(page, page.getByRole('button', { name: /Local General Hospital/ }));
    await pause(page, 1000);
    await click(page, page.getByRole('button', { name: 'Confirm Selection' }));
    await step(page, 'Submit wizard, step 1 of 3: lab values');
    await type(page, page.getByLabel('Hemoglobin (Hb)'), '12.5');
    await type(page, page.getByLabel('Creatinine'), '1.1');
    await type(page, page.getByLabel('SGPT / ALT'), '34');
    await type(page, page.getByLabel('Na / K'), '138 / 4.2');
    await click(page, page.getByRole('button', { name: 'Next: Medications' }));
    await step(page, 'Step 2 of 3: drug levels, current doses, weight and notes');
    await type(page, page.getByLabel('Tacrolimus Level'), '6.2');
    await type(page, page.getByLabel('AM', { exact: true }).first(), '2');
    await type(page, page.getByLabel('PM', { exact: true }).first(), '2');
    await type(page, page.getByLabel('Prednisolone'), '5');
    await type(page, page.getByLabel('Weight'), '70');
    await type(
      page,
      page.getByPlaceholder('Any symptoms or notes for your doctor…'),
      'Feeling well, no fever.'
    );
    await click(page, page.getByRole('button', { name: 'Next: Review' }));
    await step(page, 'Step 3 of 3: review everything, attach the lab report');
    await page.locator('#wizard-report-files').setInputFiles({
      name: 'lab-report.pdf',
      mimeType: 'application/pdf',
      buffer: labReportPdf(),
    });
    await step(page, 'Lab report PDF attached (virus-scanned after upload)');
    await click(page, page.getByRole('button', { name: 'Submit for Review' }));
    await page.waitForURL(/#\/app\/chart/);
    await expect(page.getByText(/Pending/i).first()).toBeVisible();
    await step(page, 'Submitted. The row is now pending the doctor\u2019s review', 3500);
    await click(page, page.getByRole('link', { name: 'Chat' }).first());
    await step(page, 'Chat with the care team');
    await type(
      page,
      page.getByLabel('Message', { exact: true }),
      'Hello doctor, I just submitted my follow-up.'
    );
    await click(page, page.getByRole('button', { name: 'Send' }));
    await step(page, 'Message sent. Next: the doctor reviews the submission.', 3000);
    await caption(page, '');
  });
});
/** Phone widths open reports in a new tab (ReportViewer); open it, let it load, close it. */
async function openReportOnPhone(page: Page, button: Locator): Promise<void> {
  const popupPromise = page.waitForEvent('popup');
  await click(page, button);
  const popup = await popupPromise;
  await popup.waitForLoadState('load', { timeout: 3000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
  await popup.close();
}
test('record doctor video', async ({ browser }) => {
  clips.doctor = await record(browser, 'doctor', async (page) => {
    await login(page, DOCTOR_PHONE, 'Doctor');
    await step(page, 'Dashboard: assigned patients and their flowchart');
    await click(page, page.getByRole('button', { name: new RegExp(patientName) }));
    await step(page, 'Select the patient: dated rows with range coding', 3500);
    await click(page, page.getByRole('button', { name: /^Notifications/ }));
    await step(page, 'Notification: a new follow-up was submitted');
    await click(page, page.getByRole('button', { name: /^Notifications/ }));
    await click(page, page.getByRole('button', { name: 'Update Post-Op Orders' }));
    await expect(page.getByRole('heading', { name: /Update Post-Op Orders/ })).toBeVisible();
    await step(page, 'Post-Op Orders: the patient\u2019s submitted values and current doses', 3500);
    const viewReport = page.getByRole('button', { name: 'View lab-report.pdf' });
    await expect(viewReport).toBeVisible({ timeout: 45_000 });
    await step(page, 'The patient\u2019s uploaded lab report, scanned and safe to open', 2500);
    await openReportOnPhone(page, viewReport);
    await step(page, 'On a phone the PDF opens in the browser\u2019s own viewer (new tab)', 3500);
    await page.getByRole('heading', { name: /Update Post-Op Orders/ }).scrollIntoViewIfNeeded();
    await caption(page, 'Adjust a dose, record the reason, and write a reply');
    await type(page, page.getByLabel('Prednisolone'), '7.5');
    await type(page, page.getByLabel('Reason for dose change'), 'Rejection prophylaxis');
    await type(page, page.getByLabel('Clinical notes'), doctorReply);
    await type(page, page.getByLabel('Next follow-up in (days)'), '7');
    await click(page, page.getByRole('button', { name: 'Send reply' }));
    await expect(page.getByRole('status').filter({ hasText: 'Reply sent' })).toBeVisible();
    await step(page, 'Reply sent. The dose change is logged and the patient is notified.', 3500);
    await click(page, page.getByRole('button', { name: 'Dashboard' }));
    await click(page, page.getByRole('button', { name: 'Chat' }));
    await step(page, 'Clinical chat with the patient');
    await choose(page, page.getByLabel('Patient'), patientName);
    await expect(page.getByLabel('Messages')).toContainText('I just submitted my follow-up');
    await step(page, 'The patient\u2019s message is here', 2500);
    await type(
      page,
      page.getByLabel('Message', { exact: true }),
      'Thanks. I changed your Prednisolone dose, see your response.'
    );
    await click(page, page.getByRole('button', { name: 'Send' }));
    await step(page, 'Doctor replied in chat', 3000);
    await caption(page, '');
  });
});
test('record patient video, part 2 (response)', async ({ browser }) => {
  clips.patientB = await record(browser, 'patient-b', async (page) => {
    await login(page, patientPhone, 'Patient');
    await click(page, page.getByRole('button', { name: /^Notifications/ }));
    await step(page, 'Notification: the doctor responded (no clinical details in the alert)', 3000);
    await click(page, page.getByRole('button', { name: /^Notifications/ }));
    await click(page, page.getByRole('link', { name: 'Chart' }).first());
    await step(page, 'Follow-Up History: the row is now answered');
    await click(page, page.getByRole('button', { name: 'View Response' }).first());
    await expect(page.getByText(doctorReply)).toBeVisible();
    await step(page, 'Doctor\u2019s response and the dose change (Prednisolone 5 to 7.5 mg)', 4500);
    const viewOwn = page.getByRole('button', { name: 'View lab-report.pdf' });
    await expect(viewOwn).toBeVisible({ timeout: 45_000 });
    await openReportOnPhone(page, viewOwn);
    await step(page, 'The patient opens their own uploaded report (new tab on a phone)', 3500);
    await page.getByRole('button', { name: 'Open Chat' }).scrollIntoViewIfNeeded();
    await click(page, page.getByRole('button', { name: 'Open Chat' }));
    await expect(page.getByLabel('Messages')).toContainText('I changed your Prednisolone dose');
    await step(page, 'Chat: the doctor\u2019s message', 2500);
    await type(page, page.getByLabel('Message', { exact: true }), 'Understood, thank you doctor.');
    await click(page, page.getByRole('button', { name: 'Send' }));
    await pause(page, 1500);
    await click(page, page.getByRole('link', { name: 'Care Team' }).first());
    await step(page, 'Care Team: the doctors looking after this patient', 3500);
    await click(page, page.getByRole('link', { name: 'Profile' }).first());
    await step(page, 'Profile: contact details the patient can edit', 3500);
    await caption(page, '');
  });
});
test('publish videos', () => {
  const out = [
    ...publish('self-onboarding', onboardingClips),
    ...publish('self-onboarding-admin', onboardingAdminClips),
    ...publish('connect-doctor', connectClips),
    ...publish('admin', [clips.admin]),
    ...publish('patient', [clips.patientA, clips.patientB]),
    ...publish('doctor', [clips.doctor]),
  ];
  console.log('Published:\n' + out.join('\n'));
});
