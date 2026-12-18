import fs from "node:fs";
import path from "node:path";

type BatchMemberStatus = "pending" | "done" | "failed" | "cancelled";

interface BatchMember {
  id: string;
  name: string;
  error: string;
  status: BatchMemberStatus;
  saved_path: string;
  delivery_mode: string;
  silent: boolean;
}

interface DownloadNotificationBatch {
  id: string;
  connection_id: number;
  connection_name: string;
  total: number;
  sealed: boolean;
  notified: boolean;
  created_at: number;
  members: Record<string, BatchMember>;
}

interface BatchStoreOptions {
  filePath: string;
  notifyEvent(event: any, options?: any): unknown;
}

const BATCH_ID = /^[A-Za-z0-9_-]{16,128}$/;
const TERMINAL = new Set(["done", "failed", "cancelled"]);
const MAX_STORED_BATCHES = 500;
const MAX_BATCH_SIZE = 10000;

function batchId(value: unknown) {
  return typeof value === "string" && BATCH_ID.test(value) ? value : "";
}

function count(value: unknown) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number <= MAX_BATCH_SIZE ? number : 0;
}

function memberName(job: any) {
  const source = String(job?.download_name || job?.remote_path
    || (Array.isArray(job?.remote_paths) ? job.remote_paths[0] : "") || job?.label || job?.id || "");
  return (source.replace(/\\/g, "/").split("/").filter(Boolean).pop() || source).replace(/[\r\n\u0000]+/g, " ").slice(0, 160);
}

function memberError(job: any) {
  return String(job?.error || "").replace(/[\r\n\u0000]+/g, " ").slice(0, 240);
}

/** A small durable ledger, separate from the bounded job history. */
export function createDownloadNotificationBatchStore(options: BatchStoreOptions) {
  let batches: Map<string, DownloadNotificationBatch> | null = null;

  function load() {
    if (batches) return batches;
    batches = new Map();
    try {
      const parsed = JSON.parse(fs.readFileSync(options.filePath, "utf8"));
      const records = Array.isArray(parsed?.batches) ? parsed.batches : [];
      for (const item of records) {
        const id = batchId(item?.id);
        if (!id || !item?.members || typeof item.members !== "object") continue;
        batches.set(id, {
          id,
          connection_id:Number(item.connection_id || 0),
          connection_name:String(item.connection_name || ""),
          total:count(item.total),
          sealed:item.sealed === true,
          notified:item.notified === true,
          created_at:Number(item.created_at || 0),
          members:item.members
        });
      }
    } catch {}
    return batches;
  }

  function save() {
    const records = [...load().values()];
    fs.mkdirSync(path.dirname(options.filePath), { recursive:true });
    const temporary = `${options.filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify({ version:1, batches:records }, null, 2), "utf8");
      fs.renameSync(temporary, options.filePath);
    } finally {
      try { fs.rmSync(temporary, { force:true }); } catch {}
    }
  }

  function prune() {
    const current = load();
    if (current.size <= MAX_STORED_BATCHES) return;
    for (const [id, batch] of current) {
      if (current.size <= MAX_STORED_BATCHES) break;
      if (batch.notified) current.delete(id);
    }
  }

  function notifyWhenSettled(batch: DownloadNotificationBatch) {
    if (batch.notified) return;
    const members = Object.values(batch.members);
    if (!members.length || !batch.total) return;
    if (!batch.sealed || members.length < batch.total) return;
    if (members.some(member => member.status === "pending")) return;
    if (members.every(member => member.silent)) {
      batch.notified = true;
      save();
      return;
    }
    const done = members.filter(member => member.status === "done");
    const failed = members.filter(member => member.status === "failed");
    const cancelled = members.filter(member => member.status === "cancelled");
    const title = done.length === members.length
      ? "SFTP 批量下载已完成"
      : done.length === 0 && failed.length === 0
        ? "SFTP 批量下载已取消"
        : done.length === 0
          ? "SFTP 批量下载失败"
          : "SFTP 批量下载部分完成";
    const lines = [batch.connection_name, `成功 ${done.length} 项，失败 ${failed.length} 项，取消 ${cancelled.length} 项`];
    const directories = [...new Set(done.map(member => member.saved_path).filter(Boolean))];
    if (directories.length === 1) lines.push(`已保存到 ${directories[0]}`);
    for (const member of [...failed, ...cancelled].slice(0, 3)) {
      if (member.name) lines.push(`未完成：${member.name}`);
      if (member.error) lines.push(`原因：${member.error}`);
    }
    const firstDone = done.find(member => ["download-directory", "desktop"].includes(member.delivery_mode)
      && member.saved_path && fs.existsSync(member.saved_path));
    const first = firstDone || done[0] || members[0];
    const action = {
      view:"sftp",
      connection_id:batch.connection_id,
      sftp_job_id:first.id,
      batch_summary:true,
      ...(done.length ? {
        download_job_id:first.id,
        batch_summary:true,
        can_open_file:false,
        can_open_directory:Boolean(firstDone),
        can_delete_file:false
      } : {})
    };
    batch.notified = true;
    try {
      options.notifyEvent({
        type:"sftp",
        level:failed.length ? "error" : done.length ? "success" : "info",
        title,
        message:lines.filter(Boolean).join("\n"),
        action
      }, { cooldown_ms:0, key:`sftp-download-batch:${batch.id}` });
    } catch (error) {
      batch.notified = false;
      save();
      throw error;
    }
    save();
  }

  // A transfer can finish while its desktop auto-save fails. Keep the same
  // effective outcome in both live settlement and startup recovery.
  function memberOutcome(job: any) {
    const status = String(job?.status || "");
    const failed = status === "failed"
      || (status === "done" && job?.delivery_mode === "desktop" && job?.delivery_status === "failed");
    return {
      status: failed ? "failed" : status,
      error: failed
        ? (status === "failed" ? memberError(job)
          : String(job?.delivery_error || "").replace(/[\r\n\u0000]+/g, " ").slice(0, 240) || "自动保存失败")
        : "",
      saved_path: status === "done" && !failed ? String(job?.saved_path || "") : ""
    };
  }

  function register(job: any, registration: { id?: unknown; total?: unknown } = {}) {
    if (!job?.id) return false;
    const id = batchId(registration.id ?? job.notification_batch);
    const total = count(registration.total);
    if (!id || !total) return false;
    const current = load();
    let batch = current.get(id);
    const connectionId = Number(job.connection_id || 0);
    if (!batch) {
      batch = {
        id, connection_id:connectionId, connection_name:String(job.connection_name || ""),
        total, sealed:false, notified:false, created_at:Date.now(), members:{}
      };
      current.set(id, batch);
    } else if (batch.connection_id !== connectionId) return false;
    if (batch.members[job.id]) return true;
    if (batch.sealed || batch.notified) return false;
    batch.total = Math.max(batch.total, total);
    batch.members[job.id] = {
      id:String(job.id), name:memberName(job), error:"", status:"pending",
      saved_path:"", delivery_mode:String(job.delivery_mode || ""),
      silent:job.silent_notifications === true
    };
    job.notification_batch = id;
    job.notification_batch_total = total;
    prune();
    save();
    if (Object.keys(batch.members).length >= batch.total) {
      batch.sealed = true;
      save();
      notifyWhenSettled(batch);
    }
    return true;
  }

  function settle(job: any, status: string) {
    const id = batchId(job?.notification_batch);
    if (!id || !job?.id || !TERMINAL.has(status)) return false;
    const batch = load().get(id);
    const member = batch?.members[job.id];
    if (!batch || !member) return false;
    // Terminal outcomes are append-only. A late cancellation/error callback
    // must not relabel a member that already succeeded (or vice versa).
    if (member.status !== "pending") {
      // Do not relabel the member, but retry a summary whose write failed.
      if (!batch.notified) notifyWhenSettled(batch);
      return true;
    }
    const outcome = memberOutcome({ ...job, status });
    member.status = outcome.status as BatchMemberStatus;
    member.name = memberName(job);
    member.error = outcome.status === "failed" ? outcome.error : "";
    member.saved_path = outcome.status === "done" ? outcome.saved_path : "";
    member.delivery_mode = String(job.delivery_mode || member.delivery_mode || "");
    member.silent = member.silent && job.silent_notifications === true;
    save();
    notifyWhenSettled(batch);
    return true;
  }

  function reopen(job: any) {
    const id = batchId(job?.notification_batch);
    if (!id || !job?.id) return false;
    const batch = load().get(id);
    const member = batch?.members[job.id];
    if (!batch || !member) return false;
    if (batch.notified) {
      // A retry after the summary is a new download, not another member of the
      // already-settled batch. Do not suppress its own completion notice.
      delete job.notification_batch;
      delete job.notification_batch_total;
      return true;
    }
    if (member.status !== "pending") {
      member.status = "pending";
      member.error = "";
      member.saved_path = "";
      save();
    }
    return true;
  }

  function seal(connectionId: number, id: unknown, expected?: unknown) {
    const key = batchId(id);
    const batch = load().get(key);
    if (!batch || batch.connection_id !== Number(connectionId)) return { ok:false };
    if (expected !== undefined && (!Number.isSafeInteger(expected) || Number(expected) < 0 || Number(expected) > batch.total)) return { ok:false };
    if (!batch.sealed) {
      batch.sealed = true;
      batch.total = Math.max(Object.keys(batch.members).length, Number(expected) || 0);
      for (let index = Object.keys(batch.members).length; index < batch.total; index++) {
        batch.members[`__missing_${index}`] = {
          id:`__missing_${index}`, name:"", error:"", status:"failed", saved_path:"", delivery_mode:"", silent:false
        };
      }
      save();
      notifyWhenSettled(batch);
    }
    return { ok:true, total:batch.total };
  }

  function reconcile(lookup: (id: string) => any) {
    let changed = false;
    for (const batch of load().values()) {
      if (batch.notified) continue;
      if (!batch.sealed) {
        batch.sealed = true;
        batch.total = Object.keys(batch.members).length;
        changed = true;
      }
      for (const member of Object.values(batch.members)) {
        if (member.status !== "pending") continue;
        const job = lookup(member.id);
        const outcome = memberOutcome(job);
        const status = outcome.status;
        if (TERMINAL.has(status)) {
          member.status = status as BatchMemberStatus;
          member.error = outcome.error;
          member.saved_path = outcome.saved_path;
          changed = true;
        } else if (!job) {
          member.status = "failed";
          changed = true;
        }
      }
      notifyWhenSettled(batch);
    }
    if (changed) save();
  }

  function snapshot(id: string) {
    const batch = load().get(id);
    if (!batch) return null;
    return JSON.parse(JSON.stringify(batch)) as DownloadNotificationBatch;
  }

  return { register, settle, reopen, seal, reconcile, snapshot };
}
