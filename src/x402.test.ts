import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSigner } from '@solana/kit';
import { ExactSvmScheme as FacilitatorScheme } from '@x402/svm/exact/facilitator';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import type { PaymentPayload, PaymentRequirements } from '@x402/core/types';
import { Miniflare, Response as WorkerResponse, convertV4MiniflareOptions } from 'miniflare';
import { PaidTransliterationClient } from './client';
import { CONVERT_CONFIG_VERSION, SYSTEM_PROMPT } from './prompt';
import { DEVNET, MAINNET, MODEL, USDC } from './protocol';

const payTo = 'So11111111111111111111111111111111111111112';
const origin = 'https://unimetype.test';

async function body(response: Response) {
  return await response.json() as { status: string; output?: unknown; can_retry?: boolean; compensation?: string };
}

async function setup(t: TestContext, price = '50000', allowBuyer = true) {
  const directory = mkdtempSync(join(tmpdir(), 'unimetype-x402-test-'));
  const payer = await generateKeyPairSigner();
  const sponsor = await generateKeyPairSigner();
  const stats = { settlements: 0, runs: 0, verifies: 0, paidFetches: 0 };
  const runMessages: Array<Array<{ role: string; content: string }>> = [];
  const mode = { settlementUnknown: false, submissionUnknown: false, runStatus: 'COMPLETED', rejectPayment: false, verifyStatus: 200 };
  // Real SDK signature/instruction verification; chain simulation and settlement are test doubles.
  const facilitator = new FacilitatorScheme({
    getAddresses: () => [sponsor.address],
    signTransaction: async (transaction) => transaction,
    simulateTransaction: async () => {},
    sendTransaction: async () => 'mock-chain-signature',
    confirmTransaction: async () => {},
  });
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, scriptPath: new URL('../dist/index.js', import.meta.url).pathname,
    compatibilityDate: '2026-10-08', compatibilityFlags: ['nodejs_compat'],
    d1Databases: { DB: randomUUID() },
    bindings: {
      SOLANA_NETWORK: DEVNET, SOLANA_PAY_TO: payTo, PRICE_MICRO_USDC: price,
      DEVNET_BUYER: allowBuyer ? payer.address : '',
      FACILITATOR_URL: 'https://x402.org/facilitator',
      RUNPOD_ENDPOINT_ID: 'testrunpod1', RUNPOD_API: 'test-only-not-a-real-key',
    },
    outboundService: async (request) => {
      const url = new URL(request.url);
      if (url.hostname === 'x402.org') {
        if (url.pathname.endsWith('/supported')) return WorkerResponse.json({
          kinds: [{ x402Version: 2, scheme: 'exact', network: DEVNET, extra: { feePayer: sponsor.address } }],
          extensions: [], signers: { 'solana:*': [sponsor.address] },
        });
        const body = await request.json() as { paymentPayload: PaymentPayload; paymentRequirements: PaymentRequirements };
        if (url.pathname.endsWith('/verify')) {
          stats.verifies++;
          if (mode.rejectPayment) return WorkerResponse.json({
            isValid: false, invalidReason: 'invalid_exact_svm_payload_transaction_simulation_failed',
          }, { status: mode.verifyStatus });
          return WorkerResponse.json(await facilitator.verify(body.paymentPayload, body.paymentRequirements));
        }
        if (url.pathname.endsWith('/settle')) {
          stats.settlements++;
          if (mode.settlementUnknown) return new WorkerResponse('unavailable', { status: 503 });
          return WorkerResponse.json(await facilitator.settle(body.paymentPayload, body.paymentRequirements));
        }
      }
      if (url.hostname === 'api.runpod.ai') {
        assert.equal(request.headers.get('authorization'), 'Bearer test-only-not-a-real-key');
        if (url.pathname.endsWith('/run')) {
          stats.runs++;
          const body = await request.json() as { input: { openai_input: { max_tokens: number; model: string; messages: typeof runMessages[number] } } };
          assert.equal(body.input.openai_input.model, MODEL);
          assert.equal(body.input.openai_input.max_tokens, 512);
          runMessages.push(body.input.openai_input.messages);
          if (mode.submissionUnknown) return new WorkerResponse('timeout', { status: 504 });
          return WorkerResponse.json({ id: `job-${stats.runs}`, status: 'IN_QUEUE' });
        }
        if (url.pathname.includes('/status/')) return WorkerResponse.json({
          status: mode.runStatus,
          output: [{ model: MODEL, choices: [{ message: { content: '你好' }, finish_reason: 'stop' }] }],
        });
      }
      throw new Error(`Unexpected outbound request: ${url.origin}${url.pathname}`);
    },
  }));
  t.after(() => mf.dispose());
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const db = await mf.getD1Database('DB');
  await db.exec(readFileSync(new URL('../migrations/0001_jobs.sql', import.meta.url), 'utf8').replaceAll('\n', ' '));
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin === origin) {
      if (request.headers.has('PAYMENT-SIGNATURE')) stats.paidFetches++;
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => { headers[key] = value; });
      const response = await mf.dispatchFetch(request.url, {
        method: request.method, headers,
        body: request.method === 'GET' ? undefined : await request.text(),
      });
      return new Response(await response.arrayBuffer(), { status: response.status, headers: Object.fromEntries(response.headers) });
    }
    if (request.url === 'https://rpc.test/') {
      const rpc = await request.json() as { id: unknown; method: string };
      if (rpc.method === 'getLatestBlockhash') return Response.json({ jsonrpc: '2.0', id: rpc.id,
        result: { context: { slot: 1 }, value: { blockhash: '11111111111111111111111111111111', lastValidBlockHeight: 1000 } } });
      if (rpc.method === 'getAccountInfo') {
        const mint = Buffer.alloc(82); mint[44] = 6; mint[45] = 1;
        return Response.json({ jsonrpc: '2.0', id: rpc.id, result: { context: { slot: 1 }, value: {
          data: [mint.toString('base64'), 'base64'], executable: false, lamports: 1,
          owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', rentEpoch: 0, space: 82,
        } } });
      }
    }
    throw new Error(`Unexpected client fetch: ${request.url}`);
  });
  const options = {
    baseUrl: origin, network: DEVNET, payTo, signer: payer, rpcUrl: 'https://rpc.test/',
    budgetFile: join(directory, 'budget.sqlite'), maxPerCallMicroUsdc: '50000', maxTotalMicroUsdc: '100000',
  } as const;
  const client = new PaidTransliterationClient(options);
  t.after(() => client.close());
  return { mf, db, client, options, stats, mode, directory, runMessages };
}

test('unpaid requests return a correctly bound 402 without running a GPU', async (t) => {
  const { mf, stats } = await setup(t);
  const id = randomUUID();
  const response = await mf.dispatchFetch(`${origin}/v1/transliterate`, {
    method: 'POST', headers: { 'Idempotency-Key': id, Authorization: `Bearer ${Buffer.from(randomBytes(32)).toString('hex')}` },
    body: JSON.stringify({ text: 'ni hao' }),
  });
  assert.equal(response.status, 402);
  const required = decodePaymentRequiredHeader(response.headers.get('PAYMENT-REQUIRED')!);
  assert.equal(required.x402Version, 2);
  assert.equal(required.accepts[0].amount, '50000');
  assert.equal(required.accepts[0].payTo, payTo);
  assert.equal(required.accepts[0].asset, USDC[DEVNET]);
  assert.match(String(required.accepts[0].extra.memo), /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(Buffer.from(String(required.accepts[0].extra.memo), 'base64').length, 32);
  assert.equal(stats.runs, 0);
  assert.equal(stats.settlements, 0);
});

test('browser preflight and buyer eligibility never settle or start a job', async (t) => {
  const { mf, options, stats } = await setup(t);
  const preflight = await mf.dispatchFetch(`${origin}/v1/transliterate`, { method: 'OPTIONS' });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('Access-Control-Allow-Headers')!, /PAYMENT-SIGNATURE/);
  for (const [buyer, allowed] of [[options.signer.address, true], [payTo, false]] as const) {
    const response = await mf.dispatchFetch(`${origin}/health?buyer=${buyer}`);
    assert.equal((await response.json() as { buyer_allowed: boolean }).buyer_allowed, allowed);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
  }
  const invalid = await mf.dispatchFetch(`${origin}/health?buyer=invalid`);
  assert.equal(invalid.status, 400);
  assert.equal(invalid.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(stats.settlements, 0);
  assert.equal(stats.runs, 0);
});

test('SDK auto-signs; replay and result polling never charge or submit twice', async (t) => {
  const { client, stats, db, options } = await setup(t);
  const id = randomUUID();
  const created = await client.submit(id, 'ni hao');
  assert.equal(created.status, 202, JSON.stringify(await created.clone().json()));
  assert.equal((await body(created)).status, 'queued');
  assert.ok(created.headers.get('PAYMENT-RESPONSE'));
  assert.equal(stats.settlements, 1);
  assert.equal(stats.runs, 1);
  assert.equal(client.authorizedMicroUsdc, '50000');
  const reopened = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import { PaidTransliterationClient } from './src/client.ts';
    const options = JSON.parse(process.env.TEST_BUYER_OPTIONS);
    options.signer = { address: options.signerAddress, signTransactions() { throw new Error('must_not_sign'); } };
    const client = new PaidTransliterationClient(options);
    console.log(client.authorizedMicroUsdc);
    client.close();
  `], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, TEST_BUYER_OPTIONS: JSON.stringify({ ...options, signer: undefined, signerAddress: options.signer.address }) },
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(reopened.trim(), '50000');
  const resumed = new PaidTransliterationClient(options);
  try {
    assert.equal(resumed.authorizedMicroUsdc, '50000');
    assert.equal((await resumed.submit(id, 'ni hao')).status, 202);
    const result = await resumed.status(id);
    assert.equal(result.status, 200);
    assert.deepEqual((await body(result)).output, { text: '你好', model: MODEL });
    await resumed.status(id);
    assert.equal(stats.settlements, 1);
    assert.equal(stats.runs, 1);
    const wrongToken = await fetch(`${origin}/v1/jobs/${id}`, { headers: { Authorization: `Bearer ${'f'.repeat(64)}` } });
    assert.equal(wrongToken.status, 404);
    const stored = await db.prepare('SELECT payment, token_hash FROM jobs WHERE id = ?').bind(id).first();
    assert.ok(stored?.payment);
    assert.equal(String(stored?.token_hash).length, 64);
  } finally { resumed.close(); }
});

test('every Runpod submission matches the Chinese/English Convert prompt without conversation history', async (t) => {
  const { client, mf, runMessages, mode } = await setup(t);
  const clientPrompt = SYSTEM_PROMPT;
  const id = randomUUID();
  const first = 'ni hao\njintian yao finish README';
  const second = 'qing kan https://unimetype.com';
  assert.equal((await client.submit(id, first)).status, 202);
  mode.runStatus = 'FAILED';
  await client.status(id);
  await client.retry(id);
  assert.equal((await client.submit(randomUUID(), second)).status, 202);
  assert.deepEqual(runMessages, [first, first, second].map((text) => [
    { role: 'system', content: clientPrompt }, { role: 'user', content: text },
  ]));
  const health = await mf.dispatchFetch(`${origin}/health`);
  assert.equal((await health.json() as { convert_config_version: number }).convert_config_version, CONVERT_CONFIG_VERSION);
});

test('single-call and persisted cumulative budgets block payment before signing', async (t) => {
  const { client, stats, options } = await setup(t);
  await client.submit(randomUUID(), 'one');
  const second = new PaidTransliterationClient(options);
  try {
    const responses = await Promise.allSettled([
      client.submit(randomUUID(), 'two'), second.submit(randomUUID(), 'three'),
    ]);
    assert.equal(responses.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(responses.filter((r) => r.status === 'rejected').length, 1);
    assert.equal(second.authorizedMicroUsdc, '100000');
    assert.equal(stats.settlements, 2);
    await assert.rejects(second.submit(randomUUID(), 'four'), /total_budget_exceeded/);
  } finally { second.close(); }
});

test('a quote above the single-call cap never obtains a payment signature', async (t) => {
  const { client, stats } = await setup(t, '50001');
  await assert.rejects(client.submit(randomUUID(), 'ni hao'));
  assert.equal(client.authorizedMicroUsdc, '0');
  assert.equal(stats.paidFetches, 0);
  assert.equal(stats.runs, 0);
});

test('an unapproved devnet buyer cannot spend real Runpod credits with test tokens', async (t) => {
  const { client, stats } = await setup(t, '50000', false);
  const response = await client.submit(randomUUID(), 'ni hao');
  assert.equal(response.status, 403);
  assert.equal(stats.settlements, 0);
  assert.equal(stats.runs, 0);
});

test('facilitator rejection returns its safe reason without settlement or a pending job', async (t) => {
  const { client, stats, mode, db } = await setup(t);
  mode.rejectPayment = true;
  const id = randomUUID();
  for (const status of [200, 400]) {
    mode.verifyStatus = status;
    const response = await client.submit(id, 'ni hao');
    assert.equal(response.status, 402);
    assert.equal((await response.json() as { error: string }).error, 'invalid_exact_svm_payload_transaction_simulation_failed');
    assert.equal((await client.status(id)).status, 404);
  }
  assert.equal((await db.prepare('SELECT count(*) AS count FROM jobs').first())?.count, 0);
  assert.equal(stats.settlements, 0);
  assert.equal(stats.runs, 0);
});

test('paid failure allows one free retry, then records refund_required', async (t) => {
  const { client, stats, mode } = await setup(t);
  const id = randomUUID();
  await client.submit(id, 'ni hao');
  mode.runStatus = 'FAILED';
  assert.equal((await body(await client.status(id))).can_retry, true);
  await Promise.all([client.retry(id), client.retry(id)]);
  assert.equal(stats.runs, 2);
  const failed = await body(await client.status(id));
  assert.equal(failed.compensation, 'refund_required');
  await client.retry(id);
  assert.equal(stats.runs, 2);
  assert.equal(stats.settlements, 1);
});

test('uncertain settlement retains the order and budget without invoking Runpod', async (t) => {
  const { client, stats, mode } = await setup(t);
  mode.settlementUnknown = true;
  const id = randomUUID();
  assert.equal((await body(await client.submit(id, 'ni hao'))).status, 'payment_unknown');
  await client.submit(id, 'ni hao');
  await client.retry(id);
  assert.equal(stats.settlements, 1);
  assert.equal(stats.runs, 0);
  assert.equal(client.authorizedMicroUsdc, '50000');
});

test('uncertain Runpod submission never triggers a second billable job', async (t) => {
  const { client, stats, mode } = await setup(t);
  mode.submissionUnknown = true;
  const id = randomUUID();
  assert.equal((await body(await client.submit(id, 'ni hao'))).status, 'submission_unknown');
  await client.submit(id, 'ni hao');
  await client.retry(id);
  assert.equal(stats.settlements, 1);
  assert.equal(stats.runs, 1);
});

test('a paid signature cannot buy a different task, input, or token', async (t) => {
  const { client, stats, options } = await setup(t);
  const id = randomUUID();
  await client.submit(id, 'ni hao');
  const buyerDb = new DatabaseSync(options.budgetFile);
  const purchase = buyerDb.prepare('SELECT payment, token FROM purchases WHERE id = ?').get(id)!;
  buyerDb.close();
  const submit = (jobId: string, text: string, token: string) => fetch(`${origin}/v1/transliterate`, {
    method: 'POST', headers: { 'Idempotency-Key': jobId, Authorization: `Bearer ${token}`, 'PAYMENT-SIGNATURE': String(purchase.payment) },
    body: JSON.stringify({ text }),
  });
  assert.equal((await submit(id, 'changed', String(purchase.token))).status, 409);
  assert.equal((await submit(randomUUID(), 'ni hao', String(purchase.token))).status, 402);
  assert.equal((await submit(id, 'ni hao', 'f'.repeat(64))).status, 409);
  assert.equal(stats.settlements, 1);
  assert.equal(stats.runs, 1);
});

test('invalid input and changing a budget wallet/network fail closed', async (t) => {
  const { client, options, stats, mf } = await setup(t);
  await assert.rejects(client.submit(randomUUID(), 'x'.repeat(257)), /invalid_job_or_text/);
  const response = await mf.dispatchFetch(`${origin}/v1/transliterate`, {
    method: 'POST', headers: { 'Idempotency-Key': randomUUID(), Authorization: `Bearer ${'a'.repeat(64)}` },
    body: JSON.stringify({ text: 'x'.repeat(5000) }),
  });
  assert.equal(response.status, 413);
  assert.throws(() => new PaidTransliterationClient({ ...options, network: MAINNET }), /another_wallet_or_service/);
  assert.equal(stats.runs, 0);
});
