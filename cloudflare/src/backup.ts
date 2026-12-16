// Time-sortable in R2, including multiple runs in the same minute.
export function backupId(date = new Date()): string {
  const stamp = date.toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 18);
  return `zzzkr-${stamp}-${crypto.randomUUID().replaceAll("-", "")}`;
}

/** One writer for both alarm steps and the manual backup loop. */
export class BackupWriter {
  private busy = false;
  async run<T>(write: () => Promise<T>): Promise<T | undefined> {
    if (this.busy) return undefined;
    this.busy = true;
    try { return await write(); } finally { this.busy = false; }
  }
}
