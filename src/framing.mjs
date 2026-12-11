/**
 * Stream-safe byte line framer shared by the score console and the IEM
 * orchestration module.
 *
 * A single framer owns one logical track: chunks may be cut at any byte
 * boundary (including inside a multi-byte UTF-8 sequence or a JSON frame),
 * and lines are only emitted once their terminating LF arrives. CR before LF
 * is normalised. Oversized lines are dropped and the framer resynchronises at
 * the next newline without losing later frames.
 */

export function toBytes(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (typeof SharedArrayBuffer !== "undefined" && chunk instanceof SharedArrayBuffer) {
    return new Uint8Array(chunk);
  }
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return null;
}

export class LineFramer {
  constructor({ maxFrameBytes = 1024 * 1024 } = {}) {
    this.maxFrameBytes = maxFrameBytes;
    this.decoder = new TextDecoder("utf-8");
    this.buffer = "";
    this.overflow = false;
    this.pushedBytes = 0;
  }

  push(chunk) {
    let text;
    const bytes = toBytes(chunk);
    if (bytes) {
      this.pushedBytes += bytes.length;
      text = this.decoder.decode(bytes, { stream: true });
    } else if (typeof chunk === "string") {
      text = chunk;
    } else {
      throw new TypeError("framer chunk must be a string or binary buffer");
    }

    const combined = this.buffer + text;
    const lines = [];
    let cursor = 0;

    if (this.overflow) {
      const reset = combined.indexOf("\n");
      if (reset === -1) {
        this.buffer = "";
        return lines;
      }
      cursor = reset + 1;
      this.overflow = false;
    }

    let idx;
    while ((idx = combined.indexOf("\n", cursor)) !== -1) {
      let line = combined.slice(cursor, idx);
      cursor = idx + 1;
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length > this.maxFrameBytes) continue;
      lines.push(line);
    }

    const rest = combined.slice(cursor);
    if (rest.length > this.maxFrameBytes) {
      this.buffer = "";
      this.overflow = true;
    } else {
      this.buffer = rest;
    }
    return lines;
  }

  flush() {
    const decodedTail = this.decoder.decode();
    const combined = this.buffer + decodedTail;
    this.buffer = "";
    if (this.overflow) {
      this.overflow = false;
      return [];
    }
    if (combined === "") return [];
    return [combined.endsWith("\r") ? combined.slice(0, -1) : combined];
  }

  reset() {
    this.decoder = new TextDecoder("utf-8");
    this.buffer = "";
    this.overflow = false;
  }
}

/**
 * Deterministic chunk-size plans used by the adversarial replay checks.
 * Every plan partitions the whole byte array (the caller slices with the
 * returned sizes). The generator is seeded so acceptance runs are reproducible.
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function cutPlans(byteLength, { seed = 0x1234abcd, randomMax = 48 } = {}) {
  const plans = [];
  const fixed = (size) => {
    const out = [];
    for (let off = 0; off < byteLength; off += size) out.push(Math.min(size, byteLength - off));
    return out;
  };
  plans.push({ name: "byte-at-a-time", sizes: fixed(1) });
  plans.push({ name: "fixed-3", sizes: fixed(3) });
  plans.push({ name: "fixed-17", sizes: fixed(17) });
  plans.push({ name: "seven-ways", sizes: fixed(Math.max(1, Math.ceil(byteLength / 7))) });

  const rand = mulberry32(seed);
  const random = [];
  let off = 0;
  while (off < byteLength) {
    const size = 1 + Math.floor(rand() * randomMax);
    random.push(Math.min(size, byteLength - off));
    off += size;
  }
  plans.push({ name: "random-seeded", sizes: random });

  return plans;
}

export function slicePlan(bytes, sizes) {
  const chunks = [];
  let offset = 0;
  for (const size of sizes) {
    chunks.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (offset < bytes.length) chunks.push(bytes.subarray(offset));
  return chunks;
}
