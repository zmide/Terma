import fs from "node:fs";
import path from "node:path";
import { isAndroidDistribution } from "./distribution-policy";

/** Publish a completed private file without replacing a concurrent target.
 * Android consumes the source; other platforms retain it for caller cleanup.
 */
export function publishFileNoReplace(source: string, target: string): void {
  if (!isAndroidDistribution()) { fs.linkSync(source, target); return; }
  if (path.dirname(source) !== path.dirname(target)
    || !/^\.(?:terma-upload-[a-f0-9-]{36}|terma-download-[a-f0-9-]{36}\.part)$/.test(path.basename(source))) {
    throw new Error("Invalid private file staging path");
  }
  const directory = fs.openSync(path.dirname(target), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const native = (process as unknown as {
      _linkedBinding(name: string): {commitUpload(directory: number, source: string, target: string): void};
    })._linkedBinding("terma_files");
    native.commitUpload(directory, path.basename(source), path.basename(target));
  } finally { fs.closeSync(directory); }
}
