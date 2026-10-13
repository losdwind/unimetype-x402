import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { address, createNoopSigner, createSolanaRpc } from '@solana/kit';
import { x402Client } from '@x402/core/client';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { DEFAULT_COMPUTE_UNIT_LIMIT } from '@x402/svm';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import { DEVNET, paymentMemo } from './protocol';

// No private key or wallet: this transaction is unsigned and only simulated.
const buyer = address(process.argv[2] ?? '');
const origin = 'https://unimetype-x402-devnet.s524256521.workers.dev';
const id = randomUUID();
const token = Buffer.from(randomBytes(32)).toString('hex');
const text = 'ni hao';
const response = await fetch(`${origin}/v1/transliterate`, {
  method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': id, Authorization: `Bearer ${token}` },
  body: JSON.stringify({ text }), signal: AbortSignal.timeout(30_000),
});
assert.equal(response.status, 402);
const required = decodePaymentRequiredHeader(response.headers.get('PAYMENT-REQUIRED')!);
const requirement = required.accepts[0];
assert.equal(requirement.network, DEVNET);
assert.equal(requirement.extra.memo, await paymentMemo(id, text, token, DEVNET, requirement.payTo, requirement.amount));
assert.equal(String(requirement.extra.memo).length, 44);
const rpcUrl = 'https://api.devnet.solana.com';
const client = new x402Client().register(DEVNET, new ExactSvmScheme(createNoopSigner(buyer), { rpcUrl }));
const payload = await client.createPaymentPayload(required);
const rpc = createSolanaRpc(rpcUrl);
const result = await rpc.simulateTransaction(payload.payload.transaction as Parameters<typeof rpc.simulateTransaction>[0], {
  encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true, commitment: 'confirmed',
}).send({ abortSignal: AbortSignal.timeout(30_000) });
assert.equal(result.value.err, null, JSON.stringify(result.value.err));
assert.ok(result.value.unitsConsumed !== undefined && result.value.unitsConsumed < BigInt(DEFAULT_COMPUTE_UNIT_LIMIT));
console.log(JSON.stringify({ simulated: true, signed: false, broadcast: false, memoBytes: 44,
  unitsConsumed: String(result.value.unitsConsumed), computeLimit: DEFAULT_COMPUTE_UNIT_LIMIT }));
