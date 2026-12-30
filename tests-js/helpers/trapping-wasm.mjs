/** The threaded S2 WASM with every job of `expand_batch` replaced by `unreachable`: a thread that runs on this copy traps in
 * the first job it takes, as the rare "memory access out of bounds" does. Function indices and memory layout are unchanged, so
 * threads on the copy and on the original share one search. */
export function withTrappingJobs(bytes) {
  const decoder = new TextDecoder();
  let at = 8;
  const leb = () => { let value = 0, shift = 0, byte; do { byte = bytes[at++]; value |= (byte & 0x7f) << shift; shift += 7; } while (byte & 0x80); return value >>> 0; };
  const name = () => { const length = leb(); at += length; return decoder.decode(bytes.subarray(at - length, at)); };
  const jobs = new Set(), bodies = [];
  let importedFunctions = 0;
  while (at < bytes.length) {
    const id = bytes[at++], size = leb(), end = at + size;
    if (id === 2) {
      for (let left = leb(); left > 0; left--) {
        name(); name();
        const kind = bytes[at++];
        if (kind === 0) { leb(); importedFunctions++; } else if (kind === 2) { const flags = bytes[at++]; leb(); if (flags & 1) leb(); } else throw new Error(`unexpected import kind ${kind}`);
      }
    } else if (id === 10) {
      for (let left = leb(); left > 0; left--) { const length = leb(); bodies.push([at, length]); at += length; }
    } else if (id === 0 && name() === "name") {
      while (at < end) {
        const kind = bytes[at++], length = leb(), next = at + length;
        if (kind === 1) for (let left = leb(); left > 0; left--) { const index = leb(); if (/expand_batch.*closure/.test(name())) jobs.add(index); }
        at = next;
      }
    }
    at = end;
  }
  if (jobs.size === 0) throw new Error("the build names no expand_batch job");
  const out = bytes.slice();
  for (const index of jobs) {
    const [start, length] = bodies[index - importedFunctions];
    out.fill(0x01, start, start + length); // nop
    out[start] = 0; // no locals
    out[start + 1] = 0; // unreachable
    out[start + length - 1] = 0x0b; // end
  }
  return out;
}
