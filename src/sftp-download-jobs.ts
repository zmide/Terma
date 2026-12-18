const crypto = require("node:crypto");
const {allocateDownloadStage, assertDownloadStage} = require("./services/download-staging");
const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { remotePathOperand, shellQuote, spawnRemote } = require("./sftp-job-paths");
const { spawnFileRead } = require("./sftp");
const { clearSftpJobIssue, setSftpJobIssue } = require("./sftp-job-issues");
const { archiveTarCreateOptions, normalizeArchiveFilenameEncoding, resolveArchiveFilenameEncoding } = require("./sftp-operation-commands");
const { normalizeDownloadedTarFilenames } = require("./infrastructure/tar-filename-transcoder");
const { isAndroidDistribution } = require("./infrastructure/distribution-policy");
const { publishFileNoReplace } = require("./infrastructure/file-publish");
const { createDownloadNotificationBatchStore } = require("./sftp-download-notification-batches");

function codedSftpJobError(message: string, code: string, params: any = {}) {
  const error: any = new Error(message);
  error.sftpJobCode = code;
  error.sftpJobParams = params;
  return error;
}

function downloadAbortError() {
  return Object.assign(new Error("SFTP download save aborted"), {name:"AbortError"});
}

function throwIfDownloadAborted(signal: any) {
  if (signal?.aborted) throw downloadAbortError();
}

async function moveDownloadedFile(source: string, target: string, signal: any = null) {
  throwIfDownloadAborted(signal);
  if (isAndroidDistribution()) {
    publishFileNoReplace(source, target);
    if (signal?.aborted) {
      await fsp.unlink(target);
      throw downloadAbortError();
    }
    return;
  }
  try {
    await fsp.link(source, target);
    try { await fsp.unlink(source); }
    catch (error) { try { await fsp.unlink(target); } catch {} throw error; }
    if (signal?.aborted) {
      try { await fsp.unlink(target); } catch {}
      throw downloadAbortError();
    }
    return;
  } catch (error: any) {
    if (!["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP"].includes(error?.code)) throw error;
  }

  let targetOpened = false;
  const input = fs.createReadStream(source);
  const output = fs.createWriteStream(target, {flags:"wx"});
  output.once("open", () => { targetOpened = true; });
  try {
    await pipeline(input, output, {signal});
    throwIfDownloadAborted(signal);
    await fsp.unlink(source);
    if (signal?.aborted) {
      try { await fsp.unlink(target); } catch {}
      throw downloadAbortError();
    }
  } catch (error) {
    if (targetOpened) {
      try { await fsp.unlink(target); } catch {}
    }
    throw error;
  }
}

function createSftpDownloadJobs(dependencies: any) {
  const {
    deliverSftpPaths,
    downloadsDirectory,
    finishTransferMetrics,
    formatSftpTransferSize,
    getSftpConnection,
    ignoreStoppedTransferFinish,
    jobs,
    notifyEvent,
    persistJobs,
    queueTransferJob,
    readHistory,
    notificationBatchDirectory,
    recordTransferred,
    releaseTransferSlot,
    resetTransferSpeed,
    updateTransferProgress,
    writeJsonJobs
  } = dependencies;
  const notificationBatches = createDownloadNotificationBatchStore({
    filePath:path.join(notificationBatchDirectory, "sftp-download-notification-batches.json"),
    notifyEvent
  });

  function getRemoteSize(connection: any, remotePath: string) {
    const child = spawnFileRead(connection, `wc -c < ${remotePathOperand(connection, remotePath)}`);
    return new Promise<number>((resolve, reject) => {
      let out = "";
      let err = "";
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} reject(codedSftpJobError("获取远程文件大小超时", "sftp_remote_size_timeout")); }, 15000);
      child.stdout.on("data", (chunk: any) => { out += chunk.toString(); });
      child.stderr.on("data", (chunk: any) => { err += chunk.toString(); });
      child.on("error", (error: any) => { clearTimeout(timer); reject(error); });
      child.on("close", (code: number | null) => {
        clearTimeout(timer);
        if (code !== 0) {
          if (err.trim()) return reject(new Error(err.trim()));
          return reject(codedSftpJobError(`读取远程文件大小失败（退出码 ${code ?? "?"}）`, "sftp_remote_size_failed", {exit_code:code}));
        }
        const rawSize = out.trim();
        const size = Number(rawSize);
        if (!/^\d+$/.test(rawSize) || !Number.isSafeInteger(size)) {
          return reject(codedSftpJobError("远程文件大小返回格式无效", "sftp_remote_size_failed", {exit_code:code}));
        }
        resolve(size);
      });
    });
  }

  function cleanupRemoteArchiveArtifact(job: any) {
    const remotePath = String(job?.remote_archive_path || "");
    if (!remotePath) return false;
    try {
      const connection = getSftpConnection(job.connection_id);
      const child = spawnRemote(connection, `rm -f -- ${remotePathOperand(connection, remotePath)}`);
      child.stdin?.end?.();
      child.stdout?.resume?.();
      child.stderr?.resume?.();
      job.remote_archive_path = "";
      if (job.remote_path === remotePath) job.remote_path = "";
      job.archive_ready = false;
      return true;
    } catch {
      return false;
    }
  }

  function safeLocalFilename(value: unknown) {
    const source = String(value || "download");
    const normalized = process.platform === "win32"
      ? source.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").replace(/[. ]+$/g, "")
      : source.replace(/[\x00/]/g, "_");
    return normalized || "download";
  }

  function availableLocalPath(directory: string, filename: string) {
    const parsed = path.parse(safeLocalFilename(filename));
    let target = path.join(directory, `${parsed.name}${parsed.ext}`);
    for (let index = 1; fs.existsSync(target); index += 1) target = path.join(directory, `${parsed.name} (${index})${parsed.ext}`);
    return target;
  }

  async function autoSaveDownloadedFile(job: any, signal: any = null) {
    const directory = String(job.auto_save_directory || "").trim();
    if (!directory || !job.temp_path || !fs.existsSync(job.temp_path)) return;
    try {
      throwIfDownloadAborted(signal);
      await fsp.mkdir(directory, { recursive:true });
      throwIfDownloadAborted(signal);
      assertDownloadStage(job);
      const target = availableLocalPath(directory, job.download_name || path.posix.basename(job.remote_path || "download"));
      await moveDownloadedFile(job.temp_path, target, signal);
      throwIfDownloadAborted(signal);
      job.saved_path = target;
      const originalName = String(job.download_name || path.posix.basename(job.remote_path || "download"));
      job.renamed_files = path.basename(target) === originalName ? [] : [{source:originalName, target:path.basename(target)}];
      job.delivery_status = "saved";
      job.delivered_at = Date.now();
      job.temp_path = "";
      clearSftpJobIssue(job, "delivery_error");
    } catch (error: any) {
      if (error?.name === "AbortError") throw error;
      job.delivery_status = "failed";
      setSftpJobIssue(job, "delivery_error", error.message || String(error));
    }
  }

  function savedDownloadIsFile(job: any) {
    if (!job?.saved_path) return false;
    try { return fs.statSync(job.saved_path).isFile(); }
    catch { return false; }
  }

  function downloadCompletionAction(job: any) {
    const hasSavedPath = Boolean(job?.saved_path);
    const savedFile = savedDownloadIsFile(job);
    return {
      view:"sftp",
      connection_id:job.connection_id,
      sftp_job_id:job.id,
      download_job_id:job.id,
      can_open_file:savedFile,
      can_open_directory:hasSavedPath,
      can_delete_file:savedFile
    };
  }

  function downloadCompletionMessage(job: any) {
    const message = job?.saved_path ? `已保存到 ${job.saved_path}` : `${job.connection_name} · ${job.label}`;
    const renamed = Array.isArray(job?.renamed_files) ? job.renamed_files : [];
    if (!renamed.length) return message;
    return [message, `已重命名 ${renamed.length} 项，已有文件已保留`, ...renamed.slice(0, 6).map((item: any) => `文件已重命名：${JSON.stringify(item.source)} → ${JSON.stringify(item.target)}`)].join("\n");
  }

  function persistAndNotifyDownload(job: any, status: string) {
    persistJobs(status !== "paused");
    if (notificationBatches.settle(job, status)) return;
    if ((status === "done" || status === "failed") && !job.silent_notifications) {
      notifyEvent({
        type:"sftp",
        level:status === "done" ? "success" : "error",
        title:job.archive_download
          ? (status === "done" ? "SFTP 打包下载已完成" : "SFTP 打包下载失败")
          : (status === "done" ? "SFTP 下载已完成" : "SFTP 下载失败"),
        message:`${status === "done" ? downloadCompletionMessage(job) : `${job.connection_name} · ${job.label}`}${job.warning ? `\n${job.warning}` : ""}${job.delivery_error ? `\n自动保存失败：${job.delivery_error}` : ""}${job.error ? `\n${job.error}` : ""}`,
        action:status === "done" ? downloadCompletionAction(job) : {view:"sftp", connection_id:job.connection_id, sftp_job_id:job.id}
      }, {cooldown_ms:0});
    }
  }

  function finalizeDownloadTransfer(job: any, status: string, error = "", errorCode = "", errorParams: any = {}) {
    if (job.status === "cancelled" || job.phase === "cancelling") return false;
    if (job.notification_batch) {
      if (job.notification_batch_terminal === status) return false;
      if (status === "done" || status === "failed") job.notification_batch_terminal = status;
    }
    if (status === "done") {
      if (job.temp_path && fs.existsSync(job.temp_path)) job.transferred = fs.statSync(job.temp_path).size;
      else if (job.size_known) job.transferred = Math.max(Number(job.transferred || 0), Number(job.size || 0));
      job.progress = 100;
    }
    job.status = status;
    if (status !== "paused") {
      job.phase = "";
      job.current = status === "done" ? (job.archive_download ? "打包下载已完成" : "下载已完成") : "";
      job.can_pause = false;
      job.can_cancel = false;
    }
    if (error || status === "done") setSftpJobIssue(job, "error", error, errorCode, errorParams);
    if (status !== "paused") job.finished_at = Date.now();
    if (status !== "paused") finishTransferMetrics(job);
    if (status === "done" && job.archive_download) cleanupRemoteArchiveArtifact(job);
    releaseTransferSlot(job);
    persistAndNotifyDownload(job, status);
    return true;
  }

  function finishCancelledDesktopSave(job: any) {
    try { if (job.temp_path) fs.unlinkSync(job.temp_path); } catch {}
    if (job.archive_download) cleanupRemoteArchiveArtifact(job);
    job.status = "cancelled";
    job.phase = "";
    job.current = "";
    job.can_pause = false;
    job.can_cancel = false;
    job.delivery_status = "cancelled";
    job.finished_at = Date.now();
    finishTransferMetrics(job);
    releaseTransferSlot(job);
    notificationBatches.settle(job, "cancelled");
    persistJobs(true);
  }

  function autoSaveAndFinishDownload(job: any) {
    if (job.download_finalizing) return;
    job.download_finalizing = true;
    const abortController = new AbortController();
    job.abortController = abortController;
    job.status = "running";
    job.phase = "system-saving";
    job.current = "正在保存到本机";
    job.can_pause = false;
    job.can_cancel = true;
    job.delivery_status = job.delivery_mode === "desktop" ? "saving" : "pending";
    job.finished_at = null;
    persistJobs(true);
    let finalizationError: any = null;
    void (async () => {
      const encoding = normalizeArchiveFilenameEncoding(job.archive_filename_encoding);
      if (job.archive_download && !job.archive_utf8_filenames && !["utf8", "default"].includes(encoding)) {
        try {
          await normalizeDownloadedTarFilenames(job.temp_path, encoding, abortController.signal);
        } catch (error: any) {
          if (error?.name === "AbortError") throw error;
          throw codedSftpJobError("压缩包文件名转换失败，请检查连接的文件名编码后重试", "sftp_archive_filename_conversion_failed");
        }
        job.archive_utf8_filenames = true;
        job.size = (await fsp.stat(job.temp_path)).size;
        job.transferred = job.size;
        persistJobs(true);
      }
      if (job.delivery_mode === "desktop") await autoSaveDownloadedFile(job, abortController.signal);
    })().catch((error: any) => {
      finalizationError = error;
    }).finally(() => {
      job.abortController = null;
      job.download_finalizing = false;
      if (abortController.signal.aborted || job.phase === "cancelling" || job.status === "cancelled") {
        finishCancelledDesktopSave(job);
        return;
      }
      if (finalizationError) {
        finalizeDownloadTransfer(job, "failed", finalizationError.message || String(finalizationError), finalizationError.sftpJobCode || "", finalizationError.sftpJobParams || {});
      } else finalizeDownloadTransfer(job, "done");
    });
  }

  function startLocalDeliveryJob(connectionId: number, remotePaths: unknown, targetDirectory: string, conflictMode = "rename", options: any = {}) {
    if (options.notificationBatch && (!options.notificationBatch.id || !options.notificationBatch.total)) throw new Error("批量下载参数无效");
    const connection = getSftpConnection(connectionId);
    const paths = Array.isArray(remotePaths) ? remotePaths.map(item => String(item || "")).filter(Boolean) : [];
    const id = crypto.randomUUID();
    const names = paths.map(item => path.posix.basename(item.replace(/\\/g, "/").replace(/\/+$/, "")) || "download");
    const label = String(options.label || (names.length === 1 ? `下载 ${names[0]} 到本机` : `下载 ${Math.max(1, names.length)} 项到本机`));
    const job: any = {
      id,
      connection_id:Number(connectionId),
      connection_name:connection.name,
      type:"local-delivery",
      label,
      remote_paths:paths,
      target_directory:String(targetDirectory || ""),
      conflict_mode:["error", "overwrite", "rename"].includes(String(conflictMode || "")) ? String(conflictMode) : "rename",
      delivery_mode:String(options.deliveryMode || "local-files"),
      delivery_status:"pending",
      silent_notifications:options.silentNotifications === true,
      internal_automation:options.internalAutomation === true,
      status:"pending",
      phase:"preparing",
      current:"正在准备下载",
      can_cancel:true,
      can_pause:false,
      resume_supported:false,
      stdout:"",
      stderr:"",
      error:"",
      size:0,
      size_known:false,
      progress_known:false,
      progress_unit:"bytes",
      transferred:0,
      progress:0,
      item_count:paths.length,
      item_transferred:0,
      created_at:Date.now(),
      started_at:null,
      finished_at:null
    };
    resetTransferSpeed(job);
    if (options.notificationBatch && !notificationBatches.register(job, options.notificationBatch)) throw new Error("无法登记批量下载");
    jobs.set(id, job);
    persistJobs();
    queueTransferJob("download", job, async () => {
      const current = jobs.get(id);
      if (!current) return;
      const abortController = new AbortController();
      current.abortController = abortController;
      current.phase = "local-saving";
      current.current = "正在下载到本机";
      current.can_cancel = true;
      persistJobs();
      try {
        const result = await deliverSftpPaths(connectionId, paths, current.target_directory, current.conflict_mode, {
          signal:abortController.signal,
          validateTarget:options.validateTarget,
          onFile: ({size}: any) => {
            if (current.status !== "running") return;
            const bytes = Math.max(0, Number(size || 0));
            if (bytes <= 0) return;
            current.size = Math.max(0, Number(current.size || 0)) + bytes;
            current.size_known = true;
            current.progress_known = true;
            updateTransferProgress(current);
            persistJobs();
          },
          onBytes: (bytes: number) => {
            if (current.status !== "running") return;
            recordTransferred(current, Math.max(0, Number(bytes || 0)));
            persistJobs();
          },
          onCommit: () => {
            if (current.status !== "running") return;
            current.phase = "system-saving";
            current.current = "正在保存到本机";
            current.can_cancel = false;
            persistJobs(true);
          },
          onItem: () => {
            if (current.status !== "running") return;
            current.item_transferred = Math.min(current.item_count, Number(current.item_transferred || 0) + 1);
            current.current = `已接收 ${current.item_transferred} / ${Math.max(1, current.item_count)} 项`;
            persistJobs();
          }
        });
        if (current.status === "cancelled") return;
        current.status = "done";
        current.phase = "";
        current.current = "已保存到本机";
        current.delivery_status = "saved";
        current.saved_path = result.directory;
        current.saved_files = result.files;
        current.renamed_files = (result.files || []).flatMap((file: string, index: number) => {
          const source = names[index];
          const target = path.basename(file);
          return source && source !== target ? [{source, target}] : [];
        });
        if (!current.size_known) {
          current.progress_unit = "items";
          current.size = Math.max(1, current.item_count);
          current.transferred = current.size;
          current.size_known = true;
          current.progress_known = true;
        } else {
          current.transferred = Math.max(Number(current.size || 0), Number(current.transferred || 0));
        }
        current.progress = 100;
        current.finished_at = Date.now();
        finishTransferMetrics(current);
        releaseTransferSlot(current);
        persistJobs(true);
        if (!notificationBatches.settle(current, "done") && !current.silent_notifications) {
          notifyEvent({
            type:"sftp",
            level:"success",
            title:"SFTP 下载到本机已完成",
            message:downloadCompletionMessage(current),
            action:downloadCompletionAction(current)
          }, {cooldown_ms:0});
        }
      } catch (error: any) {
        if (current.status === "cancelled" || error?.name === "AbortError") return;
        current.status = "failed";
        current.phase = "";
        current.current = "";
        current.delivery_status = "failed";
        if (error?.message) setSftpJobIssue(current, "error", error.message, error.sftpJobCode || "", error.sftpJobParams || {});
        else setSftpJobIssue(current, "error", "下载到本机失败", "sftp_local_delivery_failed");
        current.finished_at = Date.now();
        finishTransferMetrics(current);
        releaseTransferSlot(current);
        persistJobs(true);
        if (!notificationBatches.settle(current, "failed") && !current.silent_notifications) {
          notifyEvent({
            type:"sftp",
            level:"error",
            title:"SFTP 下载到本机失败",
            message:`${current.connection_name} · ${current.label}\n${current.error}`,
            action:{view:"sftp", connection_id:current.connection_id, sftp_job_id:current.id}
          }, {cooldown_ms:0});
        }
      } finally {
        current.abortController = null;
      }
    }, {phase:"local-saving", current:"正在下载到本机"});

    return {
      id,
      status:job.status,
      type:job.type,
      connection_id:job.connection_id,
      target_directory:job.target_directory,
      delivery_mode:job.delivery_mode
    };
  }

  function startDownloadJob(connectionId: number, remotePath: string, options: any = {}) {
    if (options.notificationBatch && (!options.notificationBatch.id || !options.notificationBatch.total)) throw new Error("批量下载参数无效");
    const connection = getSftpConnection(connectionId);
    const id = crypto.randomUUID();
    const basename = path.posix.basename(String(remotePath || "").replace(/\\/g, "/")) || "download";
    const stage = allocateDownloadStage(id, safeLocalFilename(basename), downloadsDirectory, options);
    const tempPath = stage.tempPath;
    const job: any = {
      id,
      connection_id:Number(connectionId),
      connection_name:connection.name,
      type:"download",
      label:`下载 ${basename}`,
      remote_path:remotePath,
      temp_path:tempPath,
      download_stage_directory:stage.directory,
      delivery_mode:options.deliveryMode === "desktop" ? "desktop" : "browser",
      delivery_status:"pending",
      auto_save_directory:stage.directory,
      silent_notifications:options.silentNotifications === true,
      internal_automation:options.internalAutomation === true,
      status:"pending",
      can_pause:true,
      resume_supported:true,
      stdout:"",
      stderr:"",
      error:"",
      size:0,
      size_known:false,
      progress_known:false,
      transferred:0,
      progress:0,
      created_at:Date.now(),
      started_at:null,
      finished_at:null
    };
    resetTransferSpeed(job);
    if (options.notificationBatch && !notificationBatches.register(job, options.notificationBatch)) throw new Error("无法登记批量下载");
    jobs.set(id, job);
    persistJobs();
    queueTransferJob("download", job, () => runDownloadJob(id, true), {phase:"preparing", current:"正在准备下载"});
    return {id, status:job.status, delivery_mode:job.delivery_mode};
  }

  function runDownloadJob(id: string, fetchSize: boolean) {
    const job = jobs.get(id);
    if (!job) return;
    const connection = getSftpConnection(job.connection_id);
    (async () => {
      try {
        if (fetchSize) {
          job.source_changed = false;
          clearSftpJobIssue(job, "warning");
          delete job.final_remote_size;
        }
        if (fetchSize || !job.size_known) {
          job.size = await getRemoteSize(connection, job.remote_path);
          if (fetchSize || !Number.isFinite(Number(job.initial_remote_size))) job.initial_remote_size = job.size;
          job.size_known = true;
          job.progress_known = true;
          updateTransferProgress(job);
          persistJobs();
        }
        if (!jobs.has(id) || job.status === "cancelled" || job.status === "paused") return;
        assertDownloadStage(job);
        let offset = fs.existsSync(job.temp_path) ? fs.statSync(job.temp_path).size : 0;
        if (job.size_known && offset > job.size) {
          fs.truncateSync(job.temp_path, 0);
          offset = 0;
        }
        job.transferred = offset;
        updateTransferProgress(job);
        if (job.size_known && offset === job.size) {
          const latestSize = await getRemoteSize(connection, job.remote_path);
          if (latestSize === job.size) {
            finishDownloadJob(id, true);
            return;
          }
          job.size = latestSize;
          job.source_changed = true;
          if (offset > latestSize) {
            fs.truncateSync(job.temp_path, 0);
            offset = 0;
            job.transferred = 0;
          }
          updateTransferProgress(job);
          persistJobs();
        }
        const command = offset > 0 ? `tail -c +${offset + 1} ${remotePathOperand(connection, job.remote_path)}` : `cat -- ${remotePathOperand(connection, job.remote_path)}`;
        const child = spawnFileRead(connection, command);
        const out = fs.createWriteStream(job.temp_path, offset > 0 ? {flags:"a"} : {});
        job.child = child;
        job.out = out;
        job.status = "running";
        job.phase = "downloading";
        job.current = job.archive_download ? "正在下载远端压缩包" : "正在下载";
        job.can_pause = true;
        job.started_at = job.started_at || Date.now();
        job.finished_at = null;
        clearSftpJobIssue(job, "error");
        resetTransferSpeed(job);
        persistJobs();
        let paused = false;
        let childClosed = false;
        let stdoutEnded = false;
        let outputEnding = false;
        let closeCode: number | null = null;
        let closeSignal: string | null = null;
        let finishStarted = false;
        const finish = (status: string, error = "", errorCode = "", errorParams: any = {}) => {
          if (ignoreStoppedTransferFinish(job, status)) return;
          if (finishStarted) return;
          if (job.finished_at && status !== "paused") return;
          finishStarted = true;
          try { out.destroy(); } catch {}
          if (status !== "paused") try { child.kill("SIGTERM"); } catch {}
          if (status === "done") {
            job.transferred = (job.size || fs.existsSync(job.temp_path)) ? fs.statSync(job.temp_path).size : job.transferred;
            job.progress = 100;
          }
          if (status === "done" && (job.delivery_mode === "desktop" || job.archive_download)) {
            autoSaveAndFinishDownload(job);
          } else {
            finalizeDownloadTransfer(job, status, error, errorCode, errorParams);
          }
        };
        const completeAfterStreams = () => {
          if (!childClosed || !stdoutEnded || outputEnding || paused || job.status === "cancelled") return;
          outputEnding = true;
          out.end(() => void (async () => {
            if (paused || job.status === "cancelled") return;
            const realSize = fs.existsSync(job.temp_path) ? fs.statSync(job.temp_path).size : 0;
            job.transferred = realSize;
            const initialRemoteSize = Math.max(0, Number(job.initial_remote_size ?? job.size ?? 0));
            let finalRemoteSize = Math.max(0, Number(job.size || 0));
            let finalSizeKnown = false;
            try {
              finalRemoteSize = Math.max(0, Number(await getRemoteSize(connection, job.remote_path) || 0));
              finalSizeKnown = true;
            } catch {}
            const sourceChanged = realSize !== initialRemoteSize || (finalSizeKnown && finalRemoteSize !== initialRemoteSize);
            if (sourceChanged) {
              job.source_changed = true;
              if (finalSizeKnown) job.final_remote_size = finalRemoteSize;
              const actualSize = formatSftpTransferSize(realSize);
              const initialSize = formatSftpTransferSize(initialRemoteSize);
              const finalSize = finalSizeKnown ? formatSftpTransferSize(finalRemoteSize) : "";
              setSftpJobIssue(
                job,
                "warning",
                `远端文件在下载期间发生变化；已保存本次读取到的 ${actualSize} 快照（开始 ${initialSize}${finalSizeKnown ? `，结束 ${finalSize}` : ""}）`,
                finalSizeKnown ? "sftp_source_changed_with_final_size" : "sftp_source_changed",
                {actual_size:actualSize, initial_size:initialSize, final_size:finalSize}
              );
              if (closeCode === 0) {
                job.size = realSize;
                job.size_known = true;
                finish("done");
                return;
              }
            }
            const sizeMatches = !job.size_known || realSize === Number(job.size || 0);
            if ((closeCode === 0 && sizeMatches) || (closeCode !== 0 && job.size > 0 && sizeMatches)) {
              finish("done");
              return;
            }
            if (!sizeMatches) {
              finish("failed", `下载不完整：应为 ${Number(job.size || 0)} 字节，实际 ${realSize} 字节`, "sftp_download_incomplete", {expected:Number(job.size || 0), actual:realSize});
              return;
            }
            if (job.stderr) finish("failed", job.stderr);
            else finish("failed", `退出码 ${closeCode ?? ""}${closeSignal ? `，信号 ${closeSignal}` : ""}`, closeSignal ? "sftp_process_exit_with_signal" : "sftp_process_exit", {exit_code:closeCode, signal:closeSignal || ""});
          })().catch((error: any) => {
            if (error?.message) finish("failed", error.message, error.sftpJobCode || "", error.sftpJobParams || {});
            else finish("failed", "下载完整性校验失败", "sftp_download_integrity_check_failed");
          }));
        };
        child.stdout.on("data", (chunk: any) => {
          if (paused) return;
          if (!out.write(chunk)) { child.stdout.pause(); out.once("drain", () => child.stdout.resume()); }
          recordTransferred(job, chunk.length);
          persistJobs();
        });
        child.stdout.on("end", () => {
          stdoutEnded = true;
          completeAfterStreams();
        });
        child.stdout.on("error", (error: any) => finish("failed", error.message));
        out.on("error", (error: any) => finish("failed", error.message));
        child.stderr.on("data", (chunk: any) => { job.stderr = `${job.stderr}${chunk.toString()}`.slice(-12000); persistJobs(); });
        child.on("error", (error: any) => finish("failed", error.message));
        child.on("close", (code: number | null, signal: string | null) => {
          if (job.status === "paused" || job.status === "cancelled") return;
          childClosed = true;
          closeCode = code;
          closeSignal = signal;
          completeAfterStreams();
        });
        job.pauseNow = () => {
          paused = true;
          try { child.stdout.pause(); } catch {}
          try { child.kill("SIGTERM"); } catch {}
          finish("paused");
        };
      } catch (error: any) {
        if (!jobs.has(id) || job.status === "paused" || job.status === "cancelled") return;
        job.status = "failed";
        if (error?.message) setSftpJobIssue(job, "error", error.message, error.sftpJobCode || "", error.sftpJobParams || {});
        else setSftpJobIssue(job, "error", "下载启动失败", "sftp_download_start_failed");
        job.finished_at = Date.now();
        releaseTransferSlot(job);
        persistJobs(true);
        if (!notificationBatches.settle(job, "failed") && !job.silent_notifications) {
          notifyEvent({type:"sftp", level:"error", title:"SFTP 下载失败", message:`${job.connection_name} · ${job.label}\n${job.error}`, action:{view:"sftp", connection_id:job.connection_id, sftp_job_id:job.id}}, {cooldown_ms:0});
        }
      }
    })();
  }

  function finishDownloadJob(id: string, complete: boolean) {
    const job = jobs.get(id);
    if (!job || job.status === "paused" || job.status === "cancelled") return;
    if (job.download_finalizing) return;
    try { job.out?.destroy(); } catch {}
    try { job.child?.kill("SIGTERM"); } catch {}
    if (complete) {
      if (job.temp_path && !fs.existsSync(job.temp_path) && Number(job.size || 0) === 0) {
        fs.mkdirSync(path.dirname(job.temp_path), {recursive:true});
        fs.writeFileSync(job.temp_path, Buffer.alloc(0), {flag:"wx"});
      }
      job.transferred = fs.existsSync(job.temp_path) ? fs.statSync(job.temp_path).size : job.transferred;
      job.progress = 100;
      if (job.delivery_mode === "desktop" || job.archive_download) autoSaveAndFinishDownload(job);
      else finalizeDownloadTransfer(job, "done");
    }
  }

  function getSftpJobFile(id: string) {
    const job = jobs.get(id) || readHistory().find((item: any) => item.id === id);
    if (!job) throw new Error("任务不存在");
    if (job.type !== "download") throw new Error("该任务没有可下载的文件");
    if (!fs.existsSync(job.temp_path)) throw new Error("临时文件不存在");
    return {path:job.temp_path, name:job.download_name || path.posix.basename(job.remote_path || "download")};
  }

  function startArchiveDownloadJob(connectionId: number, remotePaths: unknown, options: any = {}) {
    if (options.notificationBatch && (!options.notificationBatch.id || !options.notificationBatch.total)) throw new Error("批量下载参数无效");
    const connection = getSftpConnection(connectionId);
    const rawPaths = Array.isArray(remotePaths) ? remotePaths : [];
    const paths = [...new Set(rawPaths.map(item => {
      const value = String(item || "").replace(/\\/g, "/");
      if (!value || value.includes("\0") || value.length > 4096) throw new Error("打包下载路径无效");
      const normalized = path.posix.normalize(value);
      if (!normalized || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized === "/") {
        throw new Error("打包下载路径无效");
      }
      return normalized;
    }))];
    if (!paths.length || paths.length > 200) throw new Error("一次最多打包下载 200 个项目");
    const parents = new Set(paths.map(item => path.posix.dirname(item.replace(/\/+$/, "")) || "."));
    if (parents.size !== 1) throw new Error("打包下载的项目必须位于同一目录");
    const parent = [...parents][0];
    const names = paths.map(item => {
      const name = path.posix.basename(item.replace(/\/+$/, ""));
      if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) throw new Error("打包下载文件名无效");
      return name;
    });
    const id = crypto.randomUUID();
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const requestedName = String(options.filename || "").trim().replace(/\\/g, "/");
    if (requestedName.includes("/") || requestedName.includes("\0")) throw new Error("打包下载文件名不能包含路径");
    let basename = path.posix.basename(requestedName || `terma-${timestamp}.tar.gz`);
    if (!/\.(?:tar\.gz|tgz)$/i.test(basename)) basename = `${basename}.tar.gz`;
    if (Buffer.byteLength(basename, "utf8") > 255) throw new Error("打包下载文件名过长");
    const filenameEncoding = resolveArchiveFilenameEncoding(connection, options.encoding);
    const stage = allocateDownloadStage(id, safeLocalFilename(basename), downloadsDirectory, options);
    const tempPath = stage.tempPath;
    const job: any = {
      id,
      connection_id:Number(connectionId),
      connection_name:connection.name,
      type:"download",
      label:`打包下载 ${paths.length} 项`,
      archive_download:true,
      archive_source_paths:paths,
      archive_parent:parent,
      archive_names:names,
      archive_filename_encoding:filenameEncoding,
      archive_ready:false,
      remote_archive_path:"",
      remote_paths:paths,
      remote_path:"",
      download_name:basename,
      temp_path:tempPath,
      download_stage_directory:stage.directory,
      delivery_mode:options.deliveryMode === "desktop" ? "desktop" : "browser",
      delivery_status:"pending",
      auto_save_directory:stage.directory,
      silent_notifications:options.silentNotifications === true,
      internal_automation:options.internalAutomation === true,
      status:"pending",
      can_pause:false,
      can_cancel:true,
      resume_supported:true,
      stdout:"",
      stderr:"",
      error:"",
      size:0,
      size_known:false,
      progress_known:false,
      transferred:0,
      progress:0,
      created_at:Date.now(),
      started_at:null,
      finished_at:null
    };
    resetTransferSpeed(job);
    if (options.notificationBatch && !notificationBatches.register(job, options.notificationBatch)) throw new Error("无法登记批量下载");
    jobs.set(id, job);
    persistJobs();
    queueTransferJob("download", job, () => prepareArchiveDownloadJob(id), {phase:"archiving", current:"正在远端生成压缩包"});
    return {id, status:job.status, delivery_mode:job.delivery_mode};
  }

  function settleCancelledDownloadNotification(job: any) {
    if (!job?.notification_batch || job.notification_batch_terminal) return;
    notificationBatches.settle(job, "cancelled");
    job.notification_batch_terminal = "cancelled";
  }

  function settleFailedDownloadNotification(job: any) {
    if (!job?.notification_batch || job.notification_batch_terminal) return;
    notificationBatches.settle(job, "failed");
    job.notification_batch_terminal = "failed";
  }

  function resumeDownloadNotification(job: any) {
    if (!job) return;
    delete job.notification_batch_terminal;
    if (job.notification_batch) notificationBatches.reopen(job);
  }

  function failArchivePreparation(job: any, error: unknown) {
    if (!job) return;
    cleanupRemoteArchiveArtifact(job);
    if (job.status === "cancelled" || job.status === "paused") return;
    job.status = "failed";
    job.phase = "";
    job.current = "";
    job.can_pause = false;
    job.can_cancel = false;
    if (error instanceof Error && error.message) setSftpJobIssue(job, "error", error.message, (error as any).sftpJobCode || "", (error as any).sftpJobParams || {});
    else setSftpJobIssue(job, "error", String(error || "远端打包失败"), "sftp_archive_prepare_failed");
    job.finished_at = Date.now();
    finishTransferMetrics(job);
    releaseTransferSlot(job);
    persistJobs(true);
    if (!notificationBatches.settle(job, "failed") && !job.silent_notifications) {
      notifyEvent({
        type:"sftp",
        level:"error",
        title:"SFTP 打包下载失败",
        message:`${job.connection_name} · ${job.label}\n${job.error}`,
        action:{view:"sftp", connection_id:job.connection_id, sftp_job_id:job.id}
      }, {cooldown_ms:0});
    }
  }

  function prepareArchiveDownloadJob(id: string) {
    const job = jobs.get(id);
    if (!job) return;
    const connection = getSftpConnection(job.connection_id);
    const marker = `__TERMA_ARCHIVE_${crypto.randomBytes(12).toString("hex")}__:`;
    const parent = String(job.archive_parent || ".");
    const names = Array.isArray(job.archive_names) ? job.archive_names : [];
    const tarOptions = archiveTarCreateOptions(normalizeArchiveFilenameEncoding(job.archive_filename_encoding));
    const command = [
      `td_archive=$(mktemp "\${TMPDIR:-/tmp}/terma-download-XXXXXXXX.tar.gz") || exit $?`,
      `trap 'rm -f -- "$td_archive"; exit 130' 1 2 3 15`,
      `printf '%s%s\\n' ${shellQuote(marker)} "$td_archive"`,
      `if LC_ALL=C tar ${tarOptions}-C ${remotePathOperand(connection, parent)} -czf "$td_archive" -- ${names.map((name: string) => remotePathOperand(connection, name)).join(" ")}; then trap - 1 2 3 15; exit 0; else td_status=$?; trap - 1 2 3 15; rm -f -- "$td_archive"; exit "$td_status"; fi`
    ].join("; ");
    const child = spawnRemote(connection, command);
    job.child = child;
    job.status = "running";
    job.phase = "archiving";
    job.current = "正在远端生成稳定压缩包";
    job.can_pause = false;
    job.can_cancel = true;
    clearSftpJobIssue(job, "error");
    job.finished_at = null;
    job.started_at = job.started_at || Date.now();
    job.archive_ready = false;
    job.archive_utf8_filenames = false;
    resetTransferSpeed(job);
    persistJobs(true);
    let stdout = "";
    let stderr = "";
    const captureArchivePath = () => {
      const line = stdout.split(/\r?\n/).find(item => item.startsWith(marker));
      const remotePath = line ? line.slice(marker.length).trim() : "";
      if (!remotePath || remotePath.includes("\0") || remotePath.includes("\n") || remotePath.length > 4096) return;
      job.remote_archive_path = remotePath;
      persistJobs();
      if (job.status === "cancelled") cleanupRemoteArchiveArtifact(job);
    };
    child.stdout.on("data", (chunk: any) => {
      stdout = `${stdout}${chunk.toString()}`.slice(-16000);
      captureArchivePath();
    });
    child.stderr.on("data", (chunk: any) => {
      stderr = `${stderr}${chunk.toString()}`.slice(-12000);
      job.stderr = stderr;
      persistJobs();
    });
    child.on("error", (error: any) => failArchivePreparation(job, error));
    child.on("close", (code: number | null, signal: string | null) => {
      job.child = null;
      captureArchivePath();
      if (job.status === "cancelled" || job.status === "paused") {
        cleanupRemoteArchiveArtifact(job);
        return;
      }
      if (code !== 0 || !job.remote_archive_path) {
        if (stderr) failArchivePreparation(job, new Error(stderr));
        else failArchivePreparation(job, codedSftpJobError(`远端打包失败（退出码 ${code ?? ""}${signal ? `，信号 ${signal}` : ""}）`, signal ? "sftp_archive_prepare_process_exit_with_signal" : "sftp_archive_prepare_process_exit", {exit_code:code, signal:signal || ""}));
        return;
      }
      job.archive_ready = true;
      job.remote_path = job.remote_archive_path;
      job.phase = "preparing";
      job.current = "压缩完成，正在开始断点下载";
      job.can_pause = false;
      if (fs.existsSync(job.temp_path)) fs.truncateSync(job.temp_path, 0);
      job.transferred = 0;
      job.size = 0;
      job.size_known = false;
      job.progress_known = false;
      persistJobs(true);
      runDownloadJob(id, true);
    });
  }

  function resumeArchiveDownloadJob(job: any) {
    if (job.archive_ready && job.remote_archive_path) {
      job.remote_path = job.remote_archive_path;
      queueTransferJob("download", job, () => runDownloadJob(job.id, false), {phase:"preparing", current:"正在继续压缩包下载"});
    } else {
      cleanupRemoteArchiveArtifact(job);
      if (job.temp_path && fs.existsSync(job.temp_path)) fs.truncateSync(job.temp_path, 0);
      queueTransferJob("download", job, () => prepareArchiveDownloadJob(job.id), {phase:"archiving", current:"正在重新生成远端压缩包"});
    }
    return {ok:true, status:job.status};
  }

  function markSftpJobDelivered(id: string) {
    const job = jobs.get(id) || readHistory().find((item: any) => item.id === id);
    if (!job || job.type !== "download") return {ok:false};
    job.delivery_status = "delivered";
    job.delivered_at = Date.now();
    if (jobs.has(id)) persistJobs(true);
    else writeJsonJobs(readHistory());
    return {ok:true};
  }

  return {
    getRemoteSize,
    getSftpJobFile,
    cleanupRemoteArchiveArtifact,
    settleCancelledDownloadNotification,
    settleFailedDownloadNotification,
    resumeDownloadNotification,
    markSftpJobDelivered,
    reconcileDownloadNotificationBatches: notificationBatches.reconcile,
    sealDownloadNotificationBatch: notificationBatches.seal,
    downloadNotificationBatch: notificationBatches.snapshot,
    prepareArchiveDownloadJob,
    resumeArchiveDownloadJob,
    runDownloadJob,
    startArchiveDownloadJob,
    startDownloadJob,
    startLocalDeliveryJob
  };
}

module.exports = { createSftpDownloadJobs };
