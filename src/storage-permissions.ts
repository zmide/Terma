const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const securedWindowsPaths = new Set();
const permissionFailures = new Map();
const windowsSddlAliases = new Map([
  ["SY", "S-1-5-18"],
  ["BA", "S-1-5-32-544"],
  ["AU", "S-1-5-11"],
  ["BU", "S-1-5-32-545"],
  ["WD", "S-1-1-0"]
]);

function storagePermissionFailureKind(detail, platform = process.platform) {
  const text = String(detail || "").trim();
  if (platform !== "win32") return "permission-error";
  if (/does not support|not supported|unsupported|incorrect function|access control lists?.*not|file system.*acl|文件系统.*不支持.*(?:ACL|访问控制)|不支持.*(?:ACL|访问控制)|功能不受支持/i.test(text)) {
    return "unsupported-acl";
  }
  if (/access is denied|access denied|permission denied|eacces|拒绝访问|权限不足/i.test(text)) return "access-denied";
  if (/无法识别当前 Windows 用户|cannot identify.*windows user/i.test(text)) return "unknown-account";
  return "acl-error";
}

function windowsSystemExecutable(name) {
  const windowsRoot = String(process.env.SystemRoot || process.env.WINDIR || "").trim();
  const executable = windowsRoot ? path.join(windowsRoot, "System32", name) : "";
  return executable && fs.existsSync(executable) ? executable : (name.includes("\\") ? path.basename(name) : name);
}

function windowsUserSidFromOutput(output) {
  const text = Buffer.isBuffer(output) ? output.toString("latin1") : String(output || "");
  return text.match(/\bS-\d-(?:\d+-)+\d+\b/i)?.[0]?.toUpperCase() || "";
}

function windowsUserSid() {
  try {
    const result = spawnSync(windowsSystemExecutable("WindowsPowerShell\\v1.0\\powershell.exe"), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value"
    ], {encoding:"utf8", windowsHide:true});
    const sid = result.status === 0 ? windowsUserSidFromOutput(result.stdout) : "";
    if (sid) return sid;
  } catch {}
  try {
    const result = spawnSync(windowsSystemExecutable("whoami.exe"), ["/user", "/fo", "csv", "/nh"], {windowsHide:true});
    const sid = result.status === 0 ? windowsUserSidFromOutput(result.stdout) : "";
    if (sid) return sid;
  } catch {}
  return "";
}

function windowsAclSidsFromSddl(output) {
  const text = String(output || "").replace(/^\uFEFF/, "");
  const sids = [];
  for (const match of text.matchAll(/\([^()]*;;;([^()]+)\)/g)) {
    const principal = String(match[1] || "").trim().toUpperCase();
    const sid = windowsSddlAliases.get(principal) || principal;
    if (sid) sids.push(sid);
  }
  return [...new Set(sids)];
}

function windowsCommandFailure(result, operation) {
  if (result?.error?.message) return `${operation}失败：${result.error.message}`;
  const output = Buffer.concat([
    Buffer.isBuffer(result?.stderr) ? result.stderr : Buffer.from(String(result?.stderr || "")),
    Buffer.isBuffer(result?.stdout) ? result.stdout : Buffer.from(String(result?.stdout || ""))
  ]).toString("utf8").trim();
  if (output && !output.includes("\uFFFD")) return output;
  return `${operation}失败（退出码 ${result?.status ?? "unknown"}）`;
}

function permissionError(target, detail, options: any = {}) {
  const resolved = path.resolve(String(target || "."));
  const detailText = String(detail || "未知权限错误").trim();
  const failureKind = storagePermissionFailureKind(detailText);
  const message = `无法收紧 Terma 数据权限：${resolved}（${detailText}）`;
  permissionFailures.set(resolved.toLowerCase(), {
    path:resolved,
    message,
    detail:detailText,
    failure_kind:failureKind,
    platform:process.platform
  });
  if (options.required) {
    const error: any = new Error(message);
    error.code = "INSECURE_STORAGE_PERMISSIONS";
    error.path = resolved;
    error.detail = detailText;
    error.failure_kind = failureKind;
    throw error;
  }
  return false;
}

const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
const POWERSHELL_RELATIVE_PATH = "WindowsPowerShell\\v1.0\\powershell.exe";
const WINDOWS_ACL_PAYLOAD_ENV = "TERMA_ACL_PAYLOAD_B64";

const WINDOWS_HARDEN_ACL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
  `$payload=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:${WINDOWS_ACL_PAYLOAD_ENV})) | ConvertFrom-Json`,
  "$userSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User",
  "$userSidText=$userSid.Value.ToUpperInvariant()",
  "$allowed=@($userSid,[System.Security.Principal.SecurityIdentifier]'S-1-5-18',[System.Security.Principal.SecurityIdentifier]'S-1-5-32-544')",
  "$results=@()",
  "foreach($entry in @($payload)){",
  "  $target=[string]$entry.path",
  "  $isDir=[bool]$entry.directory",
  "  try{",
  "    $acl=Get-Acl -LiteralPath $target",
  "    $acl.SetAccessRuleProtection($true,$false)",
  "    foreach($rule in @($acl.GetAccessRules($true,$false,[System.Security.Principal.SecurityIdentifier]))){[void]$acl.RemoveAccessRuleSpecific($rule)}",
  "    $inheritance=if($isDir){[System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'}else{[System.Security.AccessControl.InheritanceFlags]::None}",
  "    foreach($sid in $allowed){$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($sid,[System.Security.AccessControl.FileSystemRights]::FullControl,$inheritance,[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow)))}",
  "    Set-Acl -LiteralPath $target -AclObject $acl",
  "    $verify=Get-Acl -LiteralPath $target",
  "    $results+=[pscustomobject]@{ok=$true;path=$target;directory=$isDir;protected=[bool]$verify.AreAccessRulesProtected;sddl=[string]$verify.Sddl}",
  "  }catch{",
  "    $results+=[pscustomobject]@{ok=$false;path=$target;directory=$isDir;error=[string]$_.Exception.Message}",
  "  }",
  "}",
  "[pscustomobject]@{userSid=$userSidText;results=$results} | ConvertTo-Json -Compress -Depth 4"
].join("\n");

const WINDOWS_READ_ACL_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8",
  `$target=[System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:${WINDOWS_ACL_PAYLOAD_ENV}))`,
  "$userSid=[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value.ToUpperInvariant()",
  "$acl=Get-Acl -LiteralPath $target",
  "$sids=@()",
  "$hasDeny=$false",
  "foreach($rule in @($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))){",
  "  $sids+=[string]$rule.IdentityReference.Value.ToUpperInvariant()",
  "  if($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Deny){$hasDeny=$true}",
  "}",
  "[pscustomobject]@{userSid=$userSid;protected=[bool]$acl.AreAccessRulesProtected;sddl=[string]$acl.Sddl;sids=@($sids|Select-Object -Unique);hasDeny=$hasDeny} | ConvertTo-Json -Compress -Depth 4"
].join("\n");

function runWindowsAclPowerShell(script, payload) {
  const encodedPayload = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload), "utf8").toString("base64");
  const env = { ...process.env, [WINDOWS_ACL_PAYLOAD_ENV]: encodedPayload };
  const result = spawnSync(windowsSystemExecutable(POWERSHELL_RELATIVE_PATH), [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script
  ], { env, encoding: "utf8", windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(windowsCommandFailure(result, "调用 Windows ACL API"));
  }
  const output = String(result.stdout || "").replace(/^\uFEFF/, "").trim();
  if (!output) throw new Error("Windows ACL API 未返回数据");
  return JSON.parse(output);
}

function readWindowsAclStatus(target) {
  const resolved = path.resolve(String(target || ""));
  const data = runWindowsAclPowerShell(WINDOWS_READ_ACL_SCRIPT, resolved);
  const userSid = String(data?.userSid || "").trim().toUpperCase();
  if (!/^S-\d-(?:\d+-)+\d+$/i.test(userSid)) throw new Error("无法识别当前 Windows 用户 SID");
  const sddl = String(data?.sddl || "");
  const sids = Array.isArray(data?.sids)
    ? [...new Set(data.sids.map(item => String(item || "").trim().toUpperCase()).filter(Boolean))]
    : windowsAclSidsFromSddl(sddl);
  return {
    userSid,
    protected: Boolean(data?.protected),
    sddl,
    sids,
    hasDeny: Boolean(data?.hasDeny || /\(D;/i.test(sddl))
  };
}

function verifyHardenedWindowsSddl(userSid, sddl, isProtected) {
  const sddlText = String(sddl || "");
  if (!isProtected || !/D:P/i.test(sddlText)) return "Windows ACL 继承未成功关闭";
  if (/\(D;/i.test(sddlText)) return "Windows ACL 包含未预期的拒绝规则";
  const allowed = new Set([userSid, SYSTEM_SID, ADMINISTRATORS_SID]);
  const sids = windowsAclSidsFromSddl(sddlText);
  const unexpected = sids.filter(sid => !allowed.has(sid));
  if (unexpected.length) return `仍包含未授权 ACL 主体：${unexpected.join(", ")}`;
  for (const requiredSid of allowed) {
    if (!sids.includes(requiredSid)) return `缺少必需的 ACL 主体：${requiredSid}`;
  }
  return "";
}

function applyPrivateWindowsBatch(items, options: any = {}) {
  const force = Boolean(options?.force);
  const pending = [];
  for (const item of items) {
    const resolved = path.resolve(item.target);
    const cacheKey = `${item.directory ? "d" : "f"}:${resolved.toLowerCase()}`;
    if (force) securedWindowsPaths.delete(cacheKey);
    if (force || !securedWindowsPaths.has(cacheKey)) pending.push({ path: resolved, directory: Boolean(item.directory), cacheKey });
  }
  if (!pending.length) return true;
  let response;
  try {
    response = runWindowsAclPowerShell(WINDOWS_HARDEN_ACL_SCRIPT, pending.map(({ path: p, directory }) => ({ path: p, directory })));
  } catch (error) {
    const message = error?.message || String(error);
    let allOk = true;
    for (const item of pending) {
      if (!permissionError(item.path, message, options)) allOk = false;
    }
    return allOk;
  }
  const userSid = String(response?.userSid || "").trim().toUpperCase();
  if (!/^S-\d-(?:\d+-)+\d+$/i.test(userSid)) {
    let allOk = true;
    for (const item of pending) {
      if (!permissionError(item.path, "无法识别当前 Windows 用户 SID", options)) allOk = false;
    }
    return allOk;
  }
  const results = new Map<string, any>((Array.isArray(response?.results) ? response.results : []).map(item => [String(item?.path || "").toLowerCase(), item]));
  let allOk = true;
  for (const item of pending) {
    const result: any = results.get(item.path.toLowerCase());
    if (!result || !result.ok) {
      if (!permissionError(item.path, result?.error || "写入 Windows ACL 失败", options)) allOk = false;
      continue;
    }
    const verifyError = verifyHardenedWindowsSddl(userSid, result.sddl, Boolean(result.protected));
    if (verifyError) {
      if (!permissionError(item.path, verifyError, options)) allOk = false;
      continue;
    }
    securedWindowsPaths.add(item.cacheKey);
    permissionFailures.delete(item.path.toLowerCase());
  }
  return allOk;
}

function ensurePrivateWindowsPath(target, directory, options: any = {}) {
  return applyPrivateWindowsBatch([{ target, directory }], options);
}

function ensurePrivateDirectory(directory, options: any = {}) {
  const target = String(directory || "");
  if (!target) return true;
  try {
    fs.mkdirSync(target, { recursive:true, mode:0o700 });
    if (process.platform === "win32") return ensurePrivateWindowsPath(target, true, options);
    fs.chmodSync(target, 0o700);
    permissionFailures.delete(path.resolve(target).toLowerCase());
    return true;
  } catch (error) {
    return permissionError(target, error.message || String(error), options);
  }
}

function ensurePrivateFile(file, options: any = {}) {
  const target = String(file || "");
  if (!target || !fs.existsSync(target)) return true;
  try {
    if (process.platform === "win32") return ensurePrivateWindowsPath(target, false, options);
    fs.chmodSync(target, 0o600);
    permissionFailures.delete(path.resolve(target).toLowerCase());
    return true;
  } catch (error) {
    return permissionError(target, error.message || String(error), options);
  }
}

function assertPrivateStorage(items = []) {
  if (process.platform === "win32") {
    const targets = [];
    for (const item of items) {
      if (!item?.path) continue;
      const target = String(item.path);
      try {
        if (item.directory) {
          fs.mkdirSync(target, { recursive: true, mode: 0o700 });
          targets.push({ target, directory: true });
        } else if (fs.existsSync(target)) {
          targets.push({ target, directory: false });
        }
      } catch (error) {
        permissionError(target, error.message || String(error), { required: true });
      }
    }
    applyPrivateWindowsBatch(targets, { required: true });
    return true;
  }
  for (const item of items) {
    if (!item?.path) continue;
    if (item.directory) ensurePrivateDirectory(item.path, {required:true});
    else ensurePrivateFile(item.path, {required:true});
  }
  return true;
}

function storagePermissionDiagnostics() {
  return {
    ok:permissionFailures.size === 0,
    failures:[...permissionFailures.values()]
  };
}

module.exports = {
  assertPrivateStorage,
  ensurePrivateDirectory,
  ensurePrivateFile,
  readWindowsAclStatus,
  storagePermissionFailureKind,
  storagePermissionDiagnostics,
  windowsUserSidFromOutput,
  windowsAclSidsFromSddl
};
