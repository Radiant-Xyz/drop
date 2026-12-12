/** FIFO scheduling; failures release the next job, cancellation removes pending work. */
export class UploadQueue {
  private entries: Array<{
    id: string;
    run: () => Promise<void>;
    resolve: () => void;
    reject: (reason: unknown) => void;
  }> = [];
  private running = false;
  enqueue(id: string, run: () => Promise<void>): Promise<void> {
    const completion = new Promise<void>((resolve, reject) =>
      this.entries.push({ id, run, resolve, reject }),
    );
    void this.drain();
    return completion;
  }
  cancel(id: string): boolean {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index < 0) return false;
    this.entries.splice(index, 1)[0]!.resolve();
    return true;
  }
  private async drain() {
    if (this.running) return;
    this.running = true;
    try {
      let entry;
      while ((entry = this.entries.shift())) {
        try {
          await entry.run();
          entry.resolve();
        } catch (error) {
          entry.reject(error);
        }
      }
    } finally {
      this.running = false;
    }
  }
}
