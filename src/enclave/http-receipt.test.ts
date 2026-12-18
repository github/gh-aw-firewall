import {
  BROWSER_RECEIPT_SCHEMA,
  HTTP_RECEIPT_SCHEMA,
  HttpReceiptSigner,
  computeCanonicalJsonSha256,
  computeHttpReceiptDigest,
  verifySignedBrowserReceipt,
  verifySignedHttpReceipt,
} from './http-receipt';

describe('HttpReceiptSigner', () => {
  it('signs and verifies awf-enclave-http-receipt-v1 receipts with an ephemeral Ed25519 keypair', () => {
    const signer = new HttpReceiptSigner();
    expect(signer.keyId).toMatch(/^[a-f0-9]{16}$/);
    expect(signer.publicKeyPem).toContain('BEGIN PUBLIC KEY');

    const receipt = signer.sign({
      image: 'ghcr.io/example/app@sha256:' + 'a'.repeat(64),
      method: 'POST',
      path: '/api/items?page=1',
      status: 201,
      requestSha256: '1'.repeat(64),
      responseSha256: '2'.repeat(64),
      runId: 'run-123',
      actionId: 'action-456',
    });

    expect(receipt.schema).toBe(HTTP_RECEIPT_SCHEMA);
    expect(receipt.algorithm).toBe('ed25519');
    expect(receipt.keyId).toBe(signer.keyId);
    expect(receipt.runId).toBe('run-123');
    expect(receipt.actionId).toBe('action-456');
    expect(verifySignedHttpReceipt(receipt, signer.publicKeyPem)).toBe(true);
  });

  it('rejects tampered receipts and receipts verified with a different run key', () => {
    const signerA = new HttpReceiptSigner();
    const signerB = new HttpReceiptSigner();
    const receipt = signerA.sign({
      image: 'ghcr.io/example/app@sha256:' + 'a'.repeat(64),
      method: 'GET',
      path: '/health',
      status: 200,
      requestSha256: '3'.repeat(64),
      responseSha256: '4'.repeat(64),
      runId: 'run-1',
      actionId: 'act-1',
    });

    expect(verifySignedHttpReceipt(receipt, signerB.publicKeyPem)).toBe(false);
    expect(verifySignedHttpReceipt({ ...receipt, status: 500 }, signerA.publicKeyPem)).toBe(false);
    expect(verifySignedHttpReceipt({ ...receipt, path: '/admin' }, signerA.publicKeyPem)).toBe(false);
    expect(verifySignedHttpReceipt({ ...receipt, actionId: 'act-2' }, signerA.publicKeyPem)).toBe(false);
    expect(verifySignedHttpReceipt({ ...receipt, signature: 'invalid' }, signerA.publicKeyPem)).toBe(false);
  });

  it('signs and verifies awf-enclave-browser-receipt-v1 attestations and detects tampering', () => {
    const signerA = new HttpReceiptSigner();
    const signerB = new HttpReceiptSigner();
    const httpReceipt = signerA.sign({
      image: 'ghcr.io/example/app@sha256:' + 'a'.repeat(64),
      method: 'GET',
      path: '/spa',
      status: 200,
      requestSha256: '1'.repeat(64),
      responseSha256: '2'.repeat(64),
      runId: 'run-1',
      actionId: 'act-1',
    });
    const digest = computeHttpReceiptDigest(httpReceipt);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(computeCanonicalJsonSha256({ b: 2, a: 1 })).toBe(computeCanonicalJsonSha256({ a: 1, b: 2 }));

    const browserReceipt = signerA.signBrowserReceipt({
      image: 'ghcr.io/example/browser@sha256:' + 'b'.repeat(64),
      steps_sha256: computeCanonicalJsonSha256([{ action: 'goto', path: '/spa' }]),
      final_path: '/spa',
      dialog_count: 1,
      dom_sha256: 'c'.repeat(64),
      http_receipt_digests: [digest],
      run_id: 'run-1',
      action_id: 'act-1',
    });

    expect(browserReceipt.schema).toBe(BROWSER_RECEIPT_SCHEMA);
    expect(browserReceipt.algorithm).toBe('ed25519');
    expect(browserReceipt.key_id).toBe(signerA.keyId);
    expect(verifySignedBrowserReceipt(browserReceipt, signerA.publicKeyPem)).toBe(true);
    expect(verifySignedBrowserReceipt(browserReceipt, signerB.publicKeyPem)).toBe(false);
    expect(verifySignedBrowserReceipt({ ...browserReceipt, dialog_count: 0 }, signerA.publicKeyPem)).toBe(false);
    expect(verifySignedBrowserReceipt({ ...browserReceipt, final_path: '/other' }, signerA.publicKeyPem)).toBe(false);
    expect(verifySignedBrowserReceipt({ ...browserReceipt, http_receipt_digests: [] }, signerA.publicKeyPem)).toBe(false);
  });
});
