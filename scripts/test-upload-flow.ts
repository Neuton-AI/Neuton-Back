import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const RECEIPT_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAGQAAABGCAYAAADIwUeNAAAAWklEQVR42u3BAQ0AAADCoPdPbQ8HFAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgH94AWZsAAAAASUVORK5CYII=',
  'base64',
);
const csrfBody = z.object({ token: z.string() });
const signinBody = z.object({});
const signedUploadBody = z.object({
  uploadId: z.string(),
  receiptId: z.string(),
  sources: z.array(z.object({ uploadUrl: z.string() })),
});
const completionBody = z.object({
  uploadId: z.string(),
  queued: z.boolean(),
  receiptId: z.string(),
});
async function main() {
  const api = process.env.UPLOAD_TEST_API_URL;
  const email = process.env.UPLOAD_TEST_EMAIL;
  const password = process.env.UPLOAD_TEST_PASSWORD;
  const shopId = process.env.UPLOAD_TEST_SHOP_ID;
  if (!api || !email || !password || !shopId)
    throw new Error(
      'Set UPLOAD_TEST_API_URL, UPLOAD_TEST_EMAIL, UPLOAD_TEST_PASSWORD and UPLOAD_TEST_SHOP_ID',
    );
  const origin = new URL(api).origin;
  let cookie = '';
  let proof = '';
  const post = async (path: string, body?: unknown): Promise<unknown> => {
    const response = await fetch(`${origin}/api/v1/${path}`, {
      method: 'POST',
      headers: {
        origin,
        ...(cookie ? { cookie } : {}),
        ...(proof ? { 'x-csrf-token': proof } : {}),
        'x-shop-id': shopId,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw new Error(`${path} returned ${response.status}`);
    const replacement = response.headers
      .getSetCookie()
      .find((value) => /neuton-(session|context)(-local)?=/.test(value));
    if (replacement) cookie = replacement.split(';', 1)[0] ?? replacement;
    const payload: unknown = await response.json();
    return payload;
  };
  proof = csrfBody.parse(await post('auth/csrf')).token;
  signinBody.parse(await post('auth/signin', { email, password }));
  proof = csrfBody.parse(await post('auth/csrf')).token;
  const clientRequestId = randomUUID();
  const signed = signedUploadBody.parse(
    await post('uploads/presign', {
      clientRequestId,
      kind: 'receipt',
      sources: [
        {
          originalFilename: 'upload-flow-test.png',
          contentType: 'image/png',
          byteSize: RECEIPT_PNG.length,
        },
      ],
    }),
  );
  if (
    signed.uploadId !== clientRequestId ||
    signed.receiptId !== clientRequestId
  )
    throw new Error('Document identity was not preserved');
  const [source] = signed.sources;
  if (signed.sources.length !== 1 || !source)
    throw new Error('Expected one signed source');
  const put = await fetch(source.uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': 'image/png' },
    body: RECEIPT_PNG,
    signal: AbortSignal.timeout(30000),
  });
  if (!put.ok) throw new Error(`PUT returned ${put.status}`);
  const completed = completionBody.parse(
    await post('uploads/complete', {
      uploadId: clientRequestId,
    }),
  );
  const replayed = completionBody.parse(
    await post('uploads/complete', {
      uploadId: clientRequestId,
    }),
  );
  if (
    !completed.queued ||
    replayed.uploadId !== completed.uploadId ||
    replayed.receiptId !== clientRequestId
  )
    throw new Error('Completion retry did not retain its identity');
  process.stdout.write(
    `Grouped upload and completion replay passed. Review document ${clientRequestId} in the app.\n`,
  );
}
main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
