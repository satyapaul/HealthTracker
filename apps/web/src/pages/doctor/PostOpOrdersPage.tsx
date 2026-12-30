import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Button, Card, TextField, ArrowLeftIcon } from '../../ui';
import { doctorApi, doseApi, reviewApi } from '../../api/endpoints';
import { ApiError } from '../../api/client';
import type { DoseChange, FollowUpRow } from '../../api/types';
import { DOSE_FIELDS } from '../../features/followup/field-catalog';
import { FlowChartTable, FlowChartLegend } from '../../features/doctor/FlowChartTable';
import { LabReportList } from '../../features/upload/ReportViewer';
import { StatusPill } from '../../features/followup/StatusPill';

/**
 * Update Post-Op Orders (route /doctor/patients/:patientId/rows/:rowId). Shows the submitted row,
 * lets the doctor set the prescribed doses and reply. A pending row is reviewed
 * (POST response); an already-reviewed row has its prescription amended.
 */
export function PostOpOrdersPage() {
  const { patientId = '', rowId = '' } = useParams();
  const navigate = useNavigate();
  const [row, setRow] = useState<FollowUpRow | null>(null);
  const [changes, setChanges] = useState<DoseChange[]>([]);
  const [doses, setDoses] = useState<Record<string, string>>({});
  const [tests, setTests] = useState('');
  const [meds, setMeds] = useState('');
  const [notes, setNotes] = useState('');
  const [nextDays, setNextDays] = useState('');
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      // Doctors read rows through the patient chart endpoint (RLS: assigned patients only).
      const r = (await doctorApi.getPatientRows(patientId)).rows.find((x) => x.id === rowId);
      if (!r) throw new ApiError('NOT_FOUND', 'Follow-up row not found', 404);
      setRow(r);
      setDoses({ ...r.patientReportedDoses, ...(r.doctorPrescribedDoses ?? {}) });
      if (r.status === 'reviewed') {
        setChanges((await doseApi.getDoseChanges(rowId)).doseChanges);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load this follow-up.');
    }
  }, [patientId, rowId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function save() {
    if (!row) return;
    setBusy(true);
    setError(null);
    setDone(null);
    const doctorPrescribedDoses = Object.fromEntries(
      Object.entries(doses).filter(([, v]) => v.trim() !== '')
    );
    try {
      if (row.status === 'pending') {
        const days = nextDays.trim() === '' ? undefined : Number(nextDays);
        if (days !== undefined && (!Number.isInteger(days) || days < 1)) {
          throw new ApiError(
            'VALIDATION_ERROR',
            'Next follow-up interval must be a whole number of days.',
            400
          );
        }
        await reviewApi.submit(rowId, {
          doctorPrescribedDoses,
          additionalTests: tests
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean),
          additionalMedications: meds.trim() || undefined,
          clinicalNotes: notes.trim() || undefined,
          nextFollowupIntervalDays: days,
          doseChangeReason: reason.trim() || undefined,
        });
        setDone('Reply sent to the patient.');
      } else {
        await reviewApi.amend(rowId, {
          doctorPrescribedDoses,
          doseChangeReason: reason.trim() || undefined,
        });
        setDone('Prescription updated.');
      }
      await load();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not save your orders.');
    } finally {
      setBusy(false);
    }
  }

  const pending = row?.status === 'pending';

  return (
    <div
      style={{
        maxWidth: '1000px',
        margin: '0 auto',
        padding: '24px 16px',
        display: 'grid',
        gap: '16px',
      }}
    >
      <div>
        <Button
          variant="ghost"
          leading={<ArrowLeftIcon size={18} />}
          onClick={() => navigate('/doctor')}
        >
          Dashboard
        </Button>
      </div>
      <h1 style={{ fontSize: '26px', fontWeight: 700 }}>
        Update Post-Op Orders {row && <StatusPill status={row.status} />}
      </h1>
      {error && (
        <Card>
          <p role="alert" style={{ color: 'var(--color-danger)' }}>
            {error}
          </p>
        </Card>
      )}
      {!row && !error && <p style={{ color: 'var(--color-text-muted)' }}>Loading…</p>}
      {row && (
        <>
          <FlowChartTable rows={[row]} />
          <FlowChartLegend />
          <Card>
            <LabReportList rowId={rowId} title="Uploaded lab reports" />
          </Card>
          <Card>
            <h2 style={{ fontSize: '18px', fontWeight: 700, marginBottom: '12px' }}>
              Prescribed doses
            </h2>
            <div
              style={{
                display: 'grid',
                gap: '12px',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
              }}
            >
              {DOSE_FIELDS.map((f) => (
                <TextField
                  key={f.key}
                  label={f.label}
                  value={doses[f.key] ?? ''}
                  onChange={(e) => setDoses((d) => ({ ...d, [f.key]: e.target.value }))}
                  trailingAddon={f.unit}
                  placeholder={
                    row.patientReportedDoses[f.key]
                      ? `Patient: ${row.patientReportedDoses[f.key]}`
                      : undefined
                  }
                />
              ))}
            </div>
            <div style={{ display: 'grid', gap: '12px', marginTop: '16px' }}>
              <TextField
                label="Reason for dose change"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              {pending && (
                <>
                  <TextField
                    label="Additional tests (comma separated)"
                    value={tests}
                    onChange={(e) => setTests(e.target.value)}
                  />
                  <TextField
                    label="Additional medications"
                    value={meds}
                    onChange={(e) => setMeds(e.target.value)}
                  />
                  <TextField
                    label="Clinical notes"
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                  />
                  <TextField
                    label="Next follow-up in (days)"
                    inputMode="numeric"
                    value={nextDays}
                    onChange={(e) => setNextDays(e.target.value)}
                  />
                </>
              )}
            </div>
            <Button
              size="lg"
              style={{ marginTop: '16px' }}
              disabled={busy}
              onClick={() => void save()}
            >
              {busy ? 'Saving…' : pending ? 'Send reply' : 'Update prescription'}
            </Button>
            {done && (
              <p role="status" style={{ marginTop: '10px' }}>
                {done}
              </p>
            )}
          </Card>
          <Card>
            <h2 style={{ fontSize: '18px', fontWeight: 700, marginBottom: '8px' }}>Dose history</h2>
            {changes.length === 0 && (
              <p style={{ color: 'var(--color-text-muted)' }}>No dose changes recorded.</p>
            )}
            <ul style={{ margin: 0, paddingLeft: '18px' }}>
              {changes.map((c) => (
                <li key={c.id}>
                  {DOSE_FIELDS.find((f) => f.key === c.fieldName)?.label ?? c.fieldName}:{' '}
                  {c.oldValue ?? '—'} → {c.newValue ?? '—'}
                  {c.reason ? ` (${c.reason})` : ''}
                </li>
              ))}
            </ul>
          </Card>
        </>
      )}
    </div>
  );
}
