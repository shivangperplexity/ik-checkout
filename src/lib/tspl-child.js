/* Draws one label for lib/tspl-render.js in a process of its own. In: [length][settings as JSON][PDF]; out: [length][facts as JSON][printer commands]. */
import { drawTspl } from './tspl-render.js';

const parts = []; for await (const c of process.stdin) parts.push(c);
const b = Buffer.concat(parts), n = b.readUInt32LE(0);
try {
  const { bytes, ...meta } = await drawTspl(b.subarray(4 + n), JSON.parse(b.subarray(4, 4 + n).toString()));
  const head = Buffer.from(JSON.stringify(meta)), len = Buffer.alloc(4); len.writeUInt32LE(head.length);
  process.stdout.write(Buffer.concat([len, head, Buffer.from(bytes)]), () => process.exit(0));
} catch (e) { process.stderr.write(String(e?.message || e), () => process.exit(1)); }
