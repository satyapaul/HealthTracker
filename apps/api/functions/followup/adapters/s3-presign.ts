/**
 * AWS Signature V4 query-string presign for S3 GetObject (no SDK dependency).
 * The real S3 adapter is Stage 2; this pure function is what its presignGet
 * calls. It pins the response Content-Type and Content-Disposition via the
 * `response-*` overrides so the object is rendered inline as the right type.
 */
import crypto from 'node:crypto';
export interface S3GetPresignInput {
  bucket: string;
  region: string;
  objectKey: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiresSeconds: number;
  now: Date;
  responseContentType?: string;
  responseContentDisposition?: string;
}
/** RFC 3986 percent-encoding (what SigV4 requires). */
function enc(v: string): string {
  return encodeURIComponent(v).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
}
const hmac = (key: crypto.BinaryLike, data: string): Buffer =>
  crypto.createHmac('sha256', key).update(data).digest();
export function presignS3Get(i: S3GetPresignInput): string {
  const host = `${i.bucket}.s3.${i.region}.amazonaws.com`;
  const amzDate = i.now.toISOString().replace(/[-:]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const scope = `${date}/${i.region}/s3/aws4_request`;
  const params: Record<string, string> = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${i.accessKeyId}/${scope}`,
    'X-Amz-Date': amzDate,
    'X-Amz-Expires': String(i.expiresSeconds),
    'X-Amz-SignedHeaders': 'host',
  };
  if (i.sessionToken) params['X-Amz-Security-Token'] = i.sessionToken;
  if (i.responseContentType) params['response-content-type'] = i.responseContentType;
  if (i.responseContentDisposition) {
    params['response-content-disposition'] = i.responseContentDisposition;
  }
  const canonicalQuery = Object.keys(params)
    .sort()
    .map((k) => `${enc(k)}=${enc(params[k])}`)
    .join('&');
  const canonicalPath = '/' + i.objectKey.split('/').map(enc).join('/');
  const canonicalRequest = [
    'GET',
    canonicalPath,
    canonicalQuery,
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    crypto.createHash('sha256').update(canonicalRequest).digest('hex'),
  ].join('\n');
  const kDate = hmac(`AWS4${i.secretAccessKey}`, date);
  const signingKey = hmac(hmac(hmac(kDate, i.region), 's3'), 'aws4_request');
  const signature = crypto.createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  return `https://${host}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}
/** Content-Disposition value for a (pre-sanitized) filename. */
export function contentDisposition(disposition: 'inline' | 'attachment', filename: string): string {
  return `${disposition}; filename="${filename}"`;
}
