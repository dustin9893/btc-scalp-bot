// main.ts — the Low-Friction Rider's protocol loop (agent-fun/bars-replay/v1).
//
// stdin carries newline-delimited JSON from the harness: one hello, one batch per closed 1-minute bar,
// then done. Every batch gets exactly one reply on stdout, echoing its seq, before the next batch is
// read. All trading decisions live in strategy.ts; this file only parses, dispatches and writes.

import { createInterface } from 'node:readline';
import { Rider, type Batch, type Hello, type Order } from './strategy.ts';

const MAX_REPLY_BYTES = 65_536;

let rider: Rider | null = null;

function reply(seq: number, orders: Order[]): void {
  let line = JSON.stringify({ type: 'reply', seq, orders });
  if (Buffer.byteLength(line) > MAX_REPLY_BYTES) line = JSON.stringify({ type: 'reply', seq, orders: [] });
  process.stdout.write(line + '\n');
}

function handle(raw: string): boolean {
  if (raw.trim() === '') return true;
  const msg = JSON.parse(raw) as { type: string; seq?: number };
  if (msg.type === 'hello') {
    rider = Rider.forHello(msg as unknown as Hello);
    return true;
  }
  if (msg.type === 'batch') {
    const b = msg as unknown as Batch;
    let orders: Order[] = [];
    try {
      orders = rider ? rider.onBatch(b) : [];
    } catch (err) {
      // a strategy bug must never break the protocol: answer with no orders and say why on stderr
      process.stderr.write(`batch ${b.seq}: ${(err as Error).message}\n`);
      orders = [];
    }
    reply(b.seq, orders.slice(0, 16));
    return true;
  }
  if (msg.type === 'done') return false;
  throw new Error(`unknown message type ${msg.type}`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!handle(line)) rl.close();
});
