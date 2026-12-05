import type { MergeDraft } from "../services/contracts";

/** Serializes recovery writes independently of original-file save operations. */
export class SyncMergeBuffer {
  text: string;
  version: number;
  sourceId: string;
  error: unknown;
  private copied = false;
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  constructor(
    draft: MergeDraft,
    private write: (content: string, version: number) => Promise<MergeDraft>,
    private changed: () => void,
  ) {
    this.text = draft.content;
    this.version = draft.version;
    this.sourceId = draft.sourceId;
  }
  get saving() {
    return this.pending > 0;
  }
  get canLeave() {
    return !this.saving && (!this.error || this.copied);
  }
  copiedToFile(content: string) {
    this.copied = this.text === content;
    this.changed();
  }
  change(text: string) {
    this.copied = false;
    this.text = text;
    this.pending++;
    this.changed();
    this.queue = this.queue.then(async () => {
      try {
        if (this.error) return;
        const saved = await this.write(text, this.version);
        this.version = saved.version;
        this.sourceId = saved.sourceId;
      } catch (error) {
        this.error = error;
      } finally {
        this.pending--;
        this.changed();
      }
    });
  }
  async flush() {
    let pending: Promise<void>;
    do {
      pending = this.queue;
      await pending;
    } while (pending !== this.queue);
    if (this.error) throw this.error;
    return this.text;
  }
  retry() {
    if (this.saving) return;
    this.error = undefined;
    this.change(this.text);
  }
}
