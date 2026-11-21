/** Push-based async iterable: values pushed before or during iteration are yielded in order. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiting: ((r: IteratorResult<T>) => void) | null = null;
  private ended = false;

  push(v: T): void {
    if (this.ended) return;
    if (this.waiting) {
      this.waiting({ value: v, done: false });
      this.waiting = null;
    } else this.items.push(v);
  }

  end(): void {
    this.ended = true;
    this.waiting?.({ value: undefined, done: true });
    this.waiting = null;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length) yield this.items.shift()!;
      else if (this.ended) return;
      else {
        const r = await new Promise<IteratorResult<T>>((res) => (this.waiting = res));
        if (r.done) return;
        yield r.value;
      }
    }
  }
}
