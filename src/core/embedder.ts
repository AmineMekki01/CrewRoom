/** Turns texts into normalised vectors (spec §22: a local model, no API). */
export interface Embedder {
  embed(texts: string[]): Promise<Float32Array[]>;
}

/** all-MiniLM-L6-v2 run locally (transformers.js / ONNX), downloaded once into cacheDir. */
export function localEmbedder(cacheDir: string): Embedder {
  let pipe: Promise<(texts: string[], o: object) => Promise<{ tolist(): number[][] }>> | null = null;
  const load = async () => {
    const t = await import('@huggingface/transformers');
    t.env.cacheDir = cacheDir;
    return (await t.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8' })) as never;
  };
  return {
    async embed(texts) {
      pipe ??= load().catch((e) => { pipe = null; throw e; });
      const out = await (await pipe)(texts, { pooling: 'mean', normalize: true });
      return out.tolist().map((v) => Float32Array.from(v));
    },
  };
}
