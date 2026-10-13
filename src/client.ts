import { chmodSync, closeSync, openSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { address, type TransactionSigner } from '@solana/kit';
import { x402Client, wrapFetchWithPayment } from '@x402/fetch';
import { encodePaymentSignatureHeader } from '@x402/core/http';
import { ExactSvmScheme } from '@x402/svm/exact/client';
import { atomicAmount, network, paymentMemo, USDC, UUID, validText } from './protocol';

type Options = {
  baseUrl: string;
  network: keyof typeof USDC;
  payTo: string;
  signer: TransactionSigner;
  rpcUrl: string;
  budgetFile: string;
  maxPerCallMicroUsdc: string;
  maxTotalMicroUsdc: string;
};
type Purchase = { id: string; text: string; token: string; state: string; payment: string | null };

/** Node 22+ buyer. The caller supplies a constrained signer; no private keys are accepted here. */
export class PaidTransliterationClient {
  private readonly db: DatabaseSync;
  private readonly origin: string;
  private readonly perCall: bigint;
  private readonly total: bigint;
  private readonly options: Options;

  constructor(options: Options) {
    this.options = { ...options };
    const url = new URL(options.baseUrl);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) throw new Error('https_required');
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('base_url_must_be_an_origin');
    this.origin = url.origin;
    network(options.network);
    address(options.payTo);
    this.perCall = atomicAmount(options.maxPerCallMicroUsdc);
    this.total = atomicAmount(options.maxTotalMicroUsdc);
    if (this.perCall > this.total) throw new Error('per_call_exceeds_total_budget');
    closeSync(openSync(options.budgetFile, 'a', 0o600));
    chmodSync(options.budgetFile, 0o600);
    this.db = new DatabaseSync(options.budgetFile);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS budget (id INTEGER PRIMARY KEY CHECK(id = 1), scope TEXT NOT NULL, authorized INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS purchases (id TEXT PRIMARY KEY, text TEXT NOT NULL, token TEXT NOT NULL, state TEXT NOT NULL, payment TEXT);`);
    const scope = JSON.stringify([this.origin, options.network, options.payTo, options.signer.address]);
    this.db.prepare('INSERT OR IGNORE INTO budget (id, scope) VALUES (1, ?)').run(scope);
    if (this.db.prepare('SELECT scope FROM budget WHERE id = 1').get()?.scope !== scope) {
      this.db.close();
      throw new Error('budget_file_belongs_to_another_wallet_or_service');
    }
  }

  get authorizedMicroUsdc(): string {
    return String(this.db.prepare('SELECT authorized FROM budget WHERE id = 1').get()!.authorized);
  }

  close() { this.db.close(); }

  private purchase(id: string): Purchase {
    const row = this.db.prepare('SELECT * FROM purchases WHERE id = ?').get(id);
    if (!row) throw new Error('unknown_job');
    return row as Purchase;
  }

  private reserve(id: string, amount: bigint) {
    if (amount <= 0n || amount > this.perCall) throw new Error('per_call_budget_exceeded');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const used = BigInt(this.authorizedMicroUsdc);
      if (used + amount > this.total) throw new Error('total_budget_exceeded');
      const claim = this.db.prepare("UPDATE purchases SET state = 'authorizing' WHERE id = ? AND state = 'new'").run(id);
      if (claim.changes !== 1) throw new Error('payment_creation_already_started');
      // Reserve before signing. An uncertain outcome keeps its allowance across restarts.
      this.db.prepare('UPDATE budget SET authorized = ? WHERE id = 1').run(used + amount);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  async submit(id: string, text: string): Promise<Response> {
    if (!UUID.test(id) || !validText(text)) throw new Error('invalid_job_or_text');
    this.db.prepare("INSERT OR IGNORE INTO purchases (id, text, token, state) VALUES (?, ?, ?, 'new')")
      .run(id, text, Buffer.from(randomBytes(32)).toString('hex'));
    const purchase = this.purchase(id);
    if (purchase.text !== text) throw new Error('job_input_changed');
    if (purchase.state === 'authorizing') throw new Error('payment_outcome_needs_review');
    const url = `${this.origin}/v1/transliterate`;
    const headers = {
      'Content-Type': 'application/json', Authorization: `Bearer ${purchase.token}`,
      'Idempotency-Key': id, ...(purchase.payment ? { 'PAYMENT-SIGNATURE': purchase.payment } : {}),
    };
    const init: RequestInit = { method: 'POST', headers, body: JSON.stringify({ text }), redirect: 'error' };
    const send: typeof fetch = async (input, requestInit) => {
      const request = new Request(input, requestInit);
      if (new URL(request.url).origin !== this.origin) throw new Error('unexpected_payment_destination');
      return fetch(new Request(request, { redirect: 'error', signal: AbortSignal.timeout(45_000) }));
    };
    // Reuse a saved signature directly: an expired/ambiguous payment must never trigger a fresh charge.
    if (purchase.payment) return send(url, init);
    const client = new x402Client().register(this.options.network, new ExactSvmScheme(this.options.signer, { rpcUrl: this.options.rpcUrl }));
    client.registerPolicy((version, requirements) => version !== 2 ? [] : requirements.filter((r) =>
      r.scheme === 'exact' && r.network === this.options.network && r.asset === USDC[this.options.network] &&
      r.payTo === this.options.payTo && /^[1-9][0-9]{0,14}$/.test(r.amount) && BigInt(r.amount) <= this.perCall,
    ));
    client.onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements: r }) => {
      if (paymentRequired.resource.url !== url || r.extra.memo !== await paymentMemo(id, text, purchase.token, this.options.network, this.options.payTo, r.amount)) throw new Error('payment_is_not_for_this_job');
      this.reserve(id, atomicAmount(r.amount));
    });
    client.onAfterPaymentCreation(async ({ paymentPayload }) => {
      this.db.prepare("UPDATE purchases SET state = 'signed', payment = ? WHERE id = ?")
        .run(encodePaymentSignatureHeader(paymentPayload), id);
    });
    return wrapFetchWithPayment(send, client)(url, init);
  }

  async status(id: string): Promise<Response> {
    return this.jobRequest(id, false);
  }

  async retry(id: string): Promise<Response> {
    return this.jobRequest(id, true);
  }

  private async jobRequest(id: string, retry: boolean) {
    const purchase = this.purchase(id);
    return fetch(`${this.origin}/v1/jobs/${encodeURIComponent(id)}${retry ? '/retry' : ''}`, {
      method: retry ? 'POST' : 'GET', headers: { Authorization: `Bearer ${purchase.token}` },
      redirect: 'error', signal: AbortSignal.timeout(45_000),
    });
  }
}
