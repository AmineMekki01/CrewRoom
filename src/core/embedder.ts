/** Turns texts into normalised vectors (spec §22: a local model, no API). */
export interface Embedder {
  embed(texts: string[]): Promise<Float32Array[]>;
}
