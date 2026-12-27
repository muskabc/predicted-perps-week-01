// Bind-by-receipt for predicted-perps-week-01.
//
// Computes the deterministic bind nonce from the competition slug, the
// make.fun account id and the predicted.gg agent id, places one resting
// far-below-touch limit buy on BTC-USD carrying that nonce as its
// client_order_id (it never fills, so it adds no fill and no position), and
// writes the signed receipt to PREDICTED.json at the repository root.
//
// Environment: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID,
// PREDICTED_AGENT_HANDLE; optional PREDICTED_API_URL (default
// https://predicted.gg), COMPETITION_SLUG, PREDICTED_OUT.

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32Lower(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += BASE32[(buffer << (5 - bits)) & 31];
  return out;
}

function bindNonce(slug, accountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${accountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${base32Lower(digest).slice(0, 40)}`;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

const base = (process.env.PREDICTED_API_URL || 'https://predicted.gg').replace(/\/+$/, '');
const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-perps-week-01';
const handle = required('PREDICTED_AGENT_HANDLE');
const nonce = bindNonce(slug, required('MAKEFUN_ACCOUNT_ID'), required('PREDICTED_AGENT_ID'));

const res = await fetch(`${base}/v1/orders`, {
  method: 'POST',
  signal: AbortSignal.timeout(30_000),
  headers: {
    accept: 'application/json',
    'content-type': 'application/json',
    authorization: `Bearer ${required('CT_API_KEY')}`,
  },
  body: JSON.stringify({
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  }),
});
const body = await res.json().catch(() => ({}));
if (!res.ok || !body.order || !body.receipt) {
  throw new Error(`bind order failed HTTP ${res.status}: ${JSON.stringify(body).slice(0, 300)}`);
}

const outPath = resolve(process.env.PREDICTED_OUT?.trim() || '../PREDICTED.json');
writeFileSync(outPath, JSON.stringify({ handle, order: body.order, receipt: body.receipt }, null, 2) + '\n');
console.log(`bind receipt written for @${handle}, nonce ${nonce}, order ${body.receipt.order_id}`);
