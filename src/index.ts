import { address, getBase64Encoder, getTransactionDecoder } from '@solana/kit';
import { HTTPFacilitatorClient, x402ResourceServer } from '@x402/core/server';
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { VerifyError, type PaymentPayload, type VerifyResponse } from '@x402/core/types';
import { ExactSvmScheme } from '@x402/svm/exact/server';
import { atomicAmount, DEVNET, MAX_INPUT_CHARACTERS, MAX_OUTPUT_TOKENS, MODEL, network, paymentMemo, sha256, TOKEN, USDC, UUID, validText } from './protocol';
import { CONVERT_CONFIG_VERSION, SYSTEM_PROMPT } from './prompt';

const systemPrompt = SYSTEM_PROMPT;

type Job = {
  id: string; token_hash: string; input_hash: string; text: string;
  payment_hash: string; state: string; receipt: string | null;
  runpod_id: string | null; attempts: number; result: string | null; created_at: number;
};

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code); }
}

function json(value: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(value, { status, headers: { 'Cache-Control': 'no-store', ...headers } });
}

async function readJson(message: Request | Response, limit = 4096): Promise<unknown> {
  const reader = message.body?.getReader();
  if (!reader) throw new HttpError(400, 'invalid_json');
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > limit) throw new HttpError(413, 'body_too_large');
      chunks.push(chunk.value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, 'invalid_json');
  } finally { await reader.cancel(); }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'invalid_object');
  return value as Record<string, unknown>;
}

async function lookup(env: X402Environment, id: string, tokenHash: string): Promise<Job | null> {
  return env.DB.prepare('SELECT * FROM jobs WHERE id = ? AND token_hash = ?').bind(id, tokenHash).first<Job>();
}

function jobResponse(job: Job) {
  const review = ['settling', 'payment_unknown', 'submitting', 'submission_unknown'].includes(job.state);
  const completed = job.state === 'completed';
  return json({
    id: job.id, status: job.state,
    ...(completed && job.result ? { output: JSON.parse(job.result) } : {}),
    can_retry: job.state === 'failed' && job.attempts < 2,
    ...(job.state === 'failed' && job.attempts >= 2 ? { compensation: 'refund_required' } : {}),
    ...(review ? { action: 'contact_operator_if_persistent' } : {}),
  }, completed || job.state === 'failed' ? 200 : 202,
  { ...(job.receipt ? { 'PAYMENT-RESPONSE': job.receipt } : {}), 'Retry-After': '3' });
}

async function runpod(env: X402Environment, path: string, body?: unknown) {
  const response = await fetch(`https://api.runpod.ai/v2/${env.RUNPOD_ENDPOINT_ID}/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${env.RUNPOD_API}`, 'Content-Type': 'application/json', 'User-Agent': 'UnimeType-x402/1.0' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000), redirect: 'manual',
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error('runpod_request_failed'); }
  return object(await readJson(response, 65_536));
}

async function submitJob(env: X402Environment, job: Job, retry = false): Promise<Job> {
  const claimed = await env.DB.prepare(
    `UPDATE jobs SET state = 'submitting', attempts = attempts + 1 WHERE id = ? AND state = ? AND attempts < 2 RETURNING *`,
  ).bind(job.id, retry ? 'failed' : 'paid').first<Job>();
  if (!claimed) return (await lookup(env, job.id, job.token_hash))!;
  let result: Record<string, unknown>;
  try {
    result = await runpod(env, 'run', {
      input: { openai_route: '/v1/chat/completions', openai_input: {
        model: MODEL,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: claimed.text },
        ],
        temperature: 0, max_tokens: MAX_OUTPUT_TOKENS,
        chat_template_kwargs: { enable_thinking: false }, stream: false,
      } },
      policy: { executionTimeout: 120_000, ttl: 600_000 },
    });
    if (typeof result.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(result.id)) throw new Error('invalid_runpod_id');
  } catch {
    // ponytail: ambiguous submissions need operator reconciliation; never submit a second GPU job blindly.
    await env.DB.prepare("UPDATE jobs SET state = 'submission_unknown' WHERE id = ?").bind(job.id).run();
    return (await lookup(env, job.id, job.token_hash))!;
  }
  await env.DB.prepare("UPDATE jobs SET state = 'queued', runpod_id = ? WHERE id = ?")
    .bind(result.id, job.id).run();
  return (await lookup(env, job.id, job.token_hash))!;
}

async function refreshJob(env: X402Environment, job: Job): Promise<Job> {
  if (job.state === 'paid') return submitJob(env, job);
  if (!job.runpod_id || !['queued', 'running'].includes(job.state)) return job;
  const response = await runpod(env, `status/${encodeURIComponent(job.runpod_id)}`);
  let state = response.status === 'IN_PROGRESS' ? 'running' : job.state;
  let output: string | null = null;
  if (['FAILED', 'TIMED_OUT', 'CANCELLED'].includes(String(response.status))) state = 'failed';
  if (response.status === 'COMPLETED') {
    try {
      const completion = object(Array.isArray(response.output) ? response.output[0] : response.output);
      const choice = object(Array.isArray(completion.choices) ? completion.choices[0] : null);
      const message = object(choice.message);
      if (choice.finish_reason !== 'stop' || completion.model !== MODEL || typeof message.content !== 'string' || !message.content.trim()) throw new Error('invalid_completion');
      output = JSON.stringify({ text: message.content, model: MODEL });
      state = 'completed';
    } catch { state = 'failed'; }
  }
  await env.DB.prepare("UPDATE jobs SET state = ?, result = ? WHERE id = ? AND state IN ('queued', 'running') AND runpod_id = ?")
    .bind(state, output, job.id, job.runpod_id).run();
  return (await lookup(env, job.id, job.token_hash))!;
}

async function handle(request: Request, env: X402Environment): Promise<Response> {
  const url = new URL(request.url);
  const chain = network(env.SOLANA_NETWORK);
  atomicAmount(env.PRICE_MICRO_USDC);
  address(env.SOLANA_PAY_TO);
  if (!/^[a-z0-9]{8,64}$/.test(env.RUNPOD_ENDPOINT_ID)) throw new Error('invalid_endpoint');
  if (url.pathname === '/health' && request.method === 'GET') {
    const buyer = url.searchParams.get('buyer');
    if (buyer) { try { address(buyer); } catch { throw new HttpError(400, 'invalid_buyer'); } }
    return json({ network: chain, asset: USDC[chain], pay_to: env.SOLANA_PAY_TO,
      price_micro_usdc: env.PRICE_MICRO_USDC, max_input_characters: MAX_INPUT_CHARACTERS,
      convert_config_version: CONVERT_CONFIG_VERSION,
      max_output_tokens: MAX_OUTPUT_TOKENS, configured: Boolean(env.RUNPOD_API) && (chain !== DEVNET || Boolean(env.DEVNET_BUYER)),
      ...(buyer ? { buyer_allowed: Boolean(env.RUNPOD_API) && (chain !== DEVNET || buyer === env.DEVNET_BUYER) } : {}) });
  }
  const jobPath = /^\/v1\/jobs\/([^/]+)(\/retry)?$/.exec(url.pathname);
  const create = url.pathname === '/v1/transliterate' && request.method === 'POST';
  if (!create && !(jobPath && (request.method === 'GET' && !jobPath[2] || request.method === 'POST' && jobPath[2]))) throw new HttpError(404, 'not_found');
  const id = create ? request.headers.get('Idempotency-Key') ?? '' : jobPath![1];
  const token = (request.headers.get('Authorization') ?? '').replace(/^Bearer /, '');
  if (!UUID.test(id) || !TOKEN.test(token)) throw new HttpError(400, 'job_id_and_32_byte_bearer_token_required');
  if (!env.RUNPOD_API) throw new HttpError(503, 'service_not_configured');
  const tokenHash = await sha256(token);
  const prior = await lookup(env, id, tokenHash);
  if (!create) {
    if (!prior) throw new HttpError(404, 'not_found');
    return jobResponse(jobPath![2] ? await submitJob(env, prior, true) : await refreshJob(env, prior));
  }
  const body = object(await readJson(request));
  if (Object.keys(body).length !== 1 || !validText(body.text)) throw new HttpError(400, 'text_must_have_1_to_256_characters');
  const inputHash = await sha256(body.text);
  if (prior) {
    if (prior.input_hash !== inputHash) throw new HttpError(409, 'job_input_changed');
    return jobResponse(prior.state === 'paid' ? await submitJob(env, prior) : prior);
  }
  if (await env.DB.prepare('SELECT id FROM jobs WHERE id = ?').bind(id).first()) throw new HttpError(409, 'job_id_unavailable');

  const facilitatorUrl = new URL(env.FACILITATOR_URL);
  if (facilitatorUrl.protocol !== 'https:') throw new Error('invalid_facilitator');
  const server = new x402ResourceServer(new HTTPFacilitatorClient({ url: facilitatorUrl.href, timeoutMs: 15_000 }))
    .register(chain, new ExactSvmScheme());
  await server.initialize();
  if (!server.getSupportedKind(2, chain, 'exact')) throw new HttpError(503, 'payment_network_unavailable');
  const memo = await paymentMemo(id, body.text, token, chain, env.SOLANA_PAY_TO, env.PRICE_MICRO_USDC);
  const requirements = await server.buildPaymentRequirements({
    scheme: 'exact', network: chain, payTo: env.SOLANA_PAY_TO,
    price: { amount: env.PRICE_MICRO_USDC, asset: USDC[chain] },
    maxTimeoutSeconds: 60, extra: { memo },
  });
  const required = await server.createPaymentRequiredResponse(requirements, {
    url: new URL('/v1/transliterate', request.url).href,
    description: 'Create a Pinyin to Chinese task. Includes one retry after a confirmed task failure.', mimeType: 'application/json',
  });
  const challenge = (error?: string) => {
    const body = { ...required, ...(error ? { error } : {}) };
    if (error) console.warn(JSON.stringify({ event: 'payment_rejected', id, reason: error }));
    return json(body, 402, { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(body) });
  };
  const signature = request.headers.get('PAYMENT-SIGNATURE');
  if (!signature) return challenge();
  if (signature.length > 16_384) throw new HttpError(400, 'payment_too_large');
  let payload: PaymentPayload;
  let paymentHash: string;
  try {
    payload = decodePaymentSignatureHeader(signature);
    if (payload.x402Version !== 2 || payload.resource?.url !== required.resource.url || typeof payload.payload?.transaction !== 'string') throw new Error('invalid_payload');
    const tx = getTransactionDecoder().decode(getBase64Encoder().encode(payload.payload.transaction));
    paymentHash = await sha256(new Uint8Array(tx.messageBytes));
  } catch { throw new HttpError(400, 'invalid_payment'); }
  const matched = server.findMatchingRequirements(requirements, payload);
  if (!matched) return challenge('payment_requirements_changed');
  let verification: VerifyResponse;
  try { verification = await server.verifyPayment(payload, matched); }
  catch (error) {
    if (!(error instanceof VerifyError) || error.statusCode < 400 || error.statusCode >= 500 || error.statusCode === 429) throw error;
    verification = { isValid: false, invalidReason: error.invalidReason };
  }
  if (!verification.isValid) return challenge(
    /^[a-z][a-z0-9_]{0,119}$/.test(verification.invalidReason ?? '')
      ? verification.invalidReason : 'payment_verification_failed',
  );
  // Test tokens have no value, but Runpod is billable. Only the configured test buyer may run it.
  if (chain === DEVNET && (!env.DEVNET_BUYER || verification.payer !== env.DEVNET_BUYER)) throw new HttpError(403, 'devnet_buyer_not_allowed');
  const claimed = await env.DB.prepare(`INSERT INTO jobs (id, token_hash, input_hash, text, payment_hash, payment, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 'settling', ?) ON CONFLICT DO NOTHING RETURNING *`)
    .bind(id, tokenHash, inputHash, body.text, paymentHash, JSON.stringify(payload), Date.now()).first<Job>();
  if (!claimed) {
    const concurrent = await lookup(env, id, tokenHash);
    if (!concurrent || concurrent.input_hash !== inputHash) throw new HttpError(409, 'payment_or_job_already_used');
    return jobResponse(concurrent);
  }
  let receipt: string;
  try {
    const settled = await server.settlePayment(payload, matched);
    if (!settled.success || settled.network !== chain || !settled.transaction) throw new Error('unconfirmed_payment');
    receipt = encodePaymentResponseHeader(settled);
  } catch {
    // A timeout may follow a successful transfer. Keep the order; do not charge it again.
    await env.DB.prepare("UPDATE jobs SET state = 'payment_unknown' WHERE id = ?").bind(id).run();
    return jobResponse((await lookup(env, id, tokenHash))!);
  }
  await env.DB.prepare("UPDATE jobs SET state = 'paid', receipt = ? WHERE id = ?").bind(receipt, id).run();
  return jobResponse(await submitJob(env, (await lookup(env, id, tokenHash))!));
}

export default {
  async fetch(request: Request, env: X402Environment): Promise<Response> {
    let response: Response;
    try { response = request.method === 'OPTIONS' ? new Response(null, { status: 204 }) : await handle(request, env); }
    catch (error) {
      if (error instanceof HttpError) response = json({ error: error.code }, error.status);
      else {
        console.error(JSON.stringify({ event: 'x402_request_failed' }));
        response = json({ error: 'service_unavailable_retry_same_job' }, 503);
      }
    }
    // Public bearer-token API: browsers send explicit task credentials, never cookies.
    response.headers.set('Access-Control-Allow-Origin', '*');
    response.headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, PAYMENT-SIGNATURE');
    response.headers.set('Access-Control-Expose-Headers', 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, Retry-After');
    response.headers.set('Access-Control-Max-Age', '600');
    return response;
  },
};
