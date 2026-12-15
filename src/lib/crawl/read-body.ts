/** Capped streaming body reader shared by the crawler and the connectors. */

function decoderFor(contentType: string | null): TextDecoder {
  const charset = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType ?? "")?.[1];
  if (charset) {
    try {
      return new TextDecoder(charset);
    } catch {
      // unsupported label: fall through to utf-8
    }
  }
  return new TextDecoder("utf-8");
}

/** Reads at most maxBytes of the body, cancelling the stream if there is more. */
export async function readBody(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean; bytes: number }> {
  const decoder = decoderFor(res.headers.get("content-type"));
  if (!res.body) return { text: "", truncated: false, bytes: 0 };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        truncated = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  const buf = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.length;
  }
  return { text: decoder.decode(buf), truncated, bytes: total };
}
