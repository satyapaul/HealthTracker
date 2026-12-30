import { useNavigate, useParams } from 'react-router-dom';
import { Button, ArrowLeftIcon } from '../../ui';
import { AttachmentUploader } from '../../features/upload/AttachmentUploader';

/** Upload lab-report files for an existing follow-up row (route /app/rows/:rowId/upload). */
export function UploadReportPage() {
  const { rowId = '' } = useParams();
  const navigate = useNavigate();
  return (
    <div style={{ maxWidth: '640px', margin: '0 auto', padding: '24px 16px' }}>
      <Button variant="ghost" leading={<ArrowLeftIcon size={18} />} onClick={() => navigate(-1)}>
        Back
      </Button>
      <h1 style={{ fontSize: '26px', fontWeight: 700, margin: '12px 0 16px' }}>
        Upload Lab Report
      </h1>
      <AttachmentUploader rowId={rowId} />
    </div>
  );
}
