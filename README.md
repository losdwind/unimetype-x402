# UnimeType x402 transliteration API

[UnimeType](https://unimetype.com) is a transliteration keyboard. You stay on one Latin keyboard, write Mandarin pinyin next to English, and press Convert. This repository is the paid HTTP API for that Chinese path: [pinyin to Chinese](https://unimetype.com/transliteration-api), settled on Solana with [x402](https://www.x402.org/).

The keyboard apps are not in this repo. The model weights are public separately as [UnimeType/Transliteration-4B-Safetensors](https://huggingface.co/UnimeType/Transliteration-4B-Safetensors), a Qwen3.5-4B fine-tune. This Worker sends the same Chinese-primary Convert prompt the clients use for English plus Chinese, with no surrounding context and no personal lexicon.

The hosted trial quotes **0.05 test USDC** per task (50000 atomic units) on **Solana Devnet**. Token-based pricing is a later plan. Mainnet billing is not open.

## What a call does

1. `POST /v1/transliterate` with no payment returns **HTTP 402**. The body and the `PAYMENT-REQUIRED` header are an x402 V2 exact challenge: Solana Devnet, test USDC, the recipient, and a 44-character Base64 memo. Connecting a wallet does not pay. Asking for a quote does not pay.
2. A confirmed payment returns **202** and a task id. The Worker settles the transfer before it submits the model job.
3. `GET /v1/jobs/{id}` returns the state or the text. That read does not charge again.
4. `POST /v1/jobs/{id}/retry` resubmits once, for free, after a confirmed model failure. A second confirmed failure is reported as `compensation: refund_required`. Refunds are manual.

`GET /health` reports the network, recipient, price, and limits. It does not wake the GPU.

Limits on this path: **256** Unicode characters in, **512** output tokens. The buyer chooses a UUIDv4 `Idempotency-Key` and sends `Authorization: Bearer` with a random 32-byte hex token. That token is the private credential for the task. The same key with the same text returns the existing task. The same key with different text returns 409.

The memo is the SHA-256 of the task, encoded as 44 Base64 characters with no prefix. A longer memo does not fit the compute budget.

If settlement times out, the task stays `payment_unknown` and must not be charged again. If the GPU submission times out, the task stays `submission_unknown` and must not be submitted again blindly.

## Hosted Devnet trial

The trial page is [unimetype.com/transliteration-api](https://unimetype.com/transliteration-api). The current demo origin is `https://unimetype-x402-devnet.s524256521.workers.dev`.

The public page can quote a price for any caller. The hosted GPU accepts only a buyer configured on that deployment, because a Devnet USDC transfer is free and the model job is not. A 403 `devnet_buyer_not_allowed` means the quote was real and the payer is not the one allowed to spend the GPU. Run your own Worker to choose that buyer.

The facilitator at `https://x402.org/facilitator` is for testnet. Do not point a mainnet deployment at it. The mainnet network id is documented in `src/protocol.ts` and is not deployed here.

## Run the tests

Node 22 or newer, and pnpm 10.

```bash
pnpm install
pnpm typecheck
pnpm test
```

`pnpm test` builds the Worker and runs it under workerd with a local D1 database. Solana RPC, settlement, and the GPU are test doubles. A passing test is not a transfer and not a model result.

`pnpm check:simulation <devnet-pubkey>` reads a live quote from the hosted origin and simulates an unsigned transaction. It cannot sign, broadcast, settle, or start the model.

## Deploy a Devnet worker

1. Replace `SOLANA_PAY_TO` in `wrangler.jsonc` with your recipient address.
2. Set `DEVNET_BUYER` to the public address allowed to run paid jobs. Leave it empty and Devnet jobs stay off.
3. Replace `RUNPOD_ENDPOINT_ID` and `database_id` with your own. `yourendpointid` and the zero database id are placeholders.
4. Create the D1 database and apply `migrations/`.
5. Put the GPU credential in a Worker secret named `RUNPOD_API`. Do not write it into a file that you commit.

```bash
pnpm exec wrangler login
pnpm exec wrangler d1 create unimetype-x402
pnpm exec wrangler secret put RUNPOD_API
pnpm exec wrangler d1 migrations apply unimetype-x402 --remote
pnpm deploy
```

Devnet USDC is a test token. The model host still bills the operator for GPU time.

## Call it from Node

`src/client.ts` exports `PaidTransliterationClient`. You pass an existing `@solana/kit` signer. The client does not accept a private key. It keeps a local SQLite budget and reserves the quoted amount **before** signing. The counter is authorized exposure, not confirmed spending. Amounts are integer token units.

```ts
import { randomUUID } from 'node:crypto';
import { PaidTransliterationClient } from './src/client.ts';
import { DEVNET } from './src/protocol.ts';

const client = new PaidTransliterationClient({
  baseUrl: 'https://your-worker.example',
  network: DEVNET,
  payTo: 'YOUR_RECIPIENT_ADDRESS',
  signer, // an existing @solana/kit TransactionSigner
  rpcUrl: 'https://api.devnet.solana.com',
  budgetFile: './.buyer-state/budget.sqlite',
  maxPerCallMicroUsdc: '50000',
  maxTotalMicroUsdc: '1000000',
});

const created = await client.submit(randomUUID(), 'ni hao');
```

Use `status(id)` to poll. Use `retry(id)` only after a confirmed failure. Close the client when you are done.

## Layout

| Path | Role |
| --- | --- |
| `src/index.ts` | Worker: quote, settle, job record, model submission |
| `src/protocol.ts` | Network ids, USDC mints, limits, memo |
| `src/prompt.ts` | Frozen Convert prompt for this API |
| `src/client.ts` | Node buyer with a local budget |
| `src/x402.test.ts` | Worker tests against the SDK verifier and test doubles |
| `migrations/0001_jobs.sql` | D1 job table. The payment message hash is unique |

## License

Licensed under the [MIT + No Claude License (MITNC-1.0)](LICENSE) (`LicenseRef-MITNC-1.0`) — MIT-style permissions for everyone except Anthropic, PBC.
