import { expect, test, type Page } from '@playwright/test';
import {
  caption,
  choose,
  cleanOutputs,
  click,
  pause,
  publish,
  record,
  step,
  type,
} from './recorder';
/**
 * Demo videos (admin, patient, doctor) recorded from the real UI against the
 * real local stack. Every action goes through the UI; nothing is faked.
 * Order matters so the data flows: admin onboards -> patient submits ->
 * doctor reviews and replies -> patient sees the response.
 * The patient video is two clips (before / after the doctor's review) joined by publish().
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
const hospitalName = `Demo Community Hospital ${tag}`; // attempted via UI; see gap note in the admin clip
const doctorName = `Dr Demo Physician ${tag}`;
const doctorReply = 'Levels look stable. Prednisolone adjusted; please repeat labs in 7 days.';
const clips: Record<'admin' | 'doctor' | 'patientA' | 'patientB', string> = {
  admin: '',
  doctor: '',
  patientA: '',
  patientB: '',
};
test.beforeAll(() => cleanOutputs());
async function login(page: Page, phone: string, who: string) {
  await page.goto('/#/welcome');
  await step(page, `${who}: sign in with a mobile number`, 2200);
  await type(page, page.getByLabel('Enter Mobile Number'), phone);
  await click(page, page.getByRole('button', { name: 'Send OTP' }));
  await step(page, 'A one-time code is sent. (Local demo code, fixed value.)', 1500);
  await type(page, page.getByLabel('Verification code'), OTP);
  await click(page, page.getByRole('button', { name: /verify|continue|sign in/i }));
  await page.waitForURL(/#\/(app|doctor|admin)/);
  await pause(page, 1800);
}
test('record admin video', async ({ browser }) => {
  clips.admin = await record(browser, 'admin', async (page) => {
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
    await type(page, page.getByLabel('City'), 'Demo City');
    await click(page, page.getByRole('button', { name: 'Add hospital' }));
    // Known UI gap: the form has no address/country fields, so the API rejects it.
    // Recorded as-is rather than faked.
    await expect(page.getByRole('alert')).toContainText(/required/);
    await step(
      page,
      'Known gap: the form cannot supply the address and country the API requires',
      4000
    );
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
      buffer: Buffer.from('%PDF-1.4\n%demo lab report\n%%EOF\n'),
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
    ...publish('admin', [clips.admin]),
    ...publish('patient', [clips.patientA, clips.patientB]),
    ...publish('doctor', [clips.doctor]),
  ];
  console.log('Published:\n' + out.join('\n'));
});
