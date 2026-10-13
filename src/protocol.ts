export const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const USDC = {
  [DEVNET]: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  [MAINNET]: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
} as const;
export const MODEL = 'UnimeType/Transliteration-4B-Safetensors';
export const MAX_INPUT_CHARACTERS = 256;
export const MAX_OUTPUT_TOKENS = 512;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const TOKEN = /^[0-9a-f]{64}$/;

export function network(value: string): keyof typeof USDC {
  if (value !== DEVNET && value !== MAINNET) throw new Error('unsupported_network');
  return value;
}

export function atomicAmount(value: string): bigint {
  if (!/^[1-9][0-9]{0,14}$/.test(value)) throw new Error('invalid_amount');
  return BigInt(value);
}

export function validText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    Array.from(value).length <= MAX_INPUT_CHARACTERS;
}

export async function sha256(value: string | Uint8Array): Promise<string> {
  const data = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', new Uint8Array(data));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function paymentMemo(id: string, text: string, token: string, chain: string, payTo: string, amount: string) {
  const data = JSON.stringify([id, text, await sha256(token), chain, payTo, amount, MODEL]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(data));
  // Full digest, compact encoding: the former 74-byte memo exceeded the SDK's 20,000-CU budget.
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}
