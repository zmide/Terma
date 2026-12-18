interface DeliveryJob { id: string; type: string; status: string; notification_batch?: string; notification_batch_total?: number }
interface DeliveryPort { pending: Set<string>; save(id: string): void; saved(job?: DeliveryJob): void; failed?(error: unknown): void }
/** Claim before dispatch so a synchronous refresh cannot deliver the same file twice. */
export function deliverCompletedDownloads(jobs: DeliveryJob[], port: DeliveryPort) {
  for (const job of jobs) {
    if (job.type !== 'download' || job.status !== 'done' || !port.pending.delete(job.id)) continue;
    try { port.save(job.id); port.saved(job); }
    catch (error) { port.pending.add(job.id); port.failed?.(error); }
  }
}
export function saveBrowserDownload(id: string, refresh: () => unknown) {
  if (!id || id.includes('\0')) throw new Error('Invalid download ID');
  const anchor = document.createElement('a');
  anchor.href = `/api/sftp/jobs/${encodeURIComponent(id)}/fetch`;
  anchor.download = '';
  document.body.appendChild(anchor);
  try { anchor.click(); }
  finally { setTimeout(() => anchor.remove(), 1000); }
  setTimeout(() => { void Promise.resolve().then(refresh).catch(() => {}); }, 1500);
}

/**
 * Browser downloads are driven by the page, not the backend. A multi-file
 * selection shares one success toast while each file still receives its own
 * click and delayed refresh. No notice is shown until the browser accepts it.
 */
export function createBrowserSaveNotices(notify: (text: string, level: 'success' | 'error', options?: {replaceKey?: string; action?: Record<string, unknown>}) => void,
  text: (key: string, params?: Record<string, unknown>) => string) {
  const seen = new Map<string, { total: number; ids: Set<string> }>();
  function saved(id: string, batch?: { id?: unknown; total?: unknown } | null) {
    const batchId = typeof batch?.id === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(batch.id) ? batch.id : '';
    const total = Number(batch?.total);
    if (!batchId || !Number.isSafeInteger(total) || total < 2 || total > 10000) {
      notify(text('sftp:task_ui.browser_saved'), 'success');
      return;
    }
    let entry = seen.get(batchId);
    if (!entry) { entry = { total, ids: new Set() }; seen.set(batchId, entry); }
    if (entry.ids.has(id)) return;
    entry.ids.add(id);
    if (seen.size > 100) seen.delete(seen.keys().next().value!);
    const message = entry.ids.size === entry.total
      ? text('sftp:task_ui.browser_saved_batch', { count: entry.ids.size })
      : text('sftp:task_ui.browser_saved_progress', { completed: entry.ids.size, total: entry.total });
    notify(message, 'success', { replaceKey:`sftp-browser-save:${batchId}` });
  }
  return { saved, clear: () => seen.clear() };
}
