const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { readFrontendDomain } = require("./frontend-source");
const { loadFrontendService } = require("./frontend-service-test-helper");
const root = path.resolve(__dirname, "..");
const {
  __cacheDirectorySnapshot,
  __cachedDirectorySnapshot,
  __loadDirectorySnapshot,
  __remoteBackupVersionTimestamp,
  buildClearRemoteRecycleCommand,
  buildDeleteRemoteRecycleCommand,
  buildListRemoteRecycleCommand,
  buildRecycleRemotePathCommand,
  buildRestoreRemoteRecycleCommand,
  buildRemoteCreateFileCommand,
  __buildRemoteDirectoryEntriesCommand,
  __mapNativeSftpEntries,
  __buildRemoteDirectoryReadCommand,
  __buildRemotePagedDirectoryEntriesCommand,
  __buildRemoteRecursiveDirectoryEntriesCommand,
  __parseRemoteDirectoryOutput,
  __parseRemotePagedDirectoryOutput,
  __normalizeRemoteDirectoryReadError,
  __shouldFallbackToPagedDirectoryRead,
  __buildReadRemoteBinaryCommand,
  __buildStreamRemoteOpenCommand,
  buildRemoteDirectorySizeCommand,
  buildRemotePermissionCommand,
  invalidateRemoteDirectoryCache,
  normalizeRemotePermissionRequest,
  normalizeRemoteDirectoryListOptions,
  parseRemoteRecycleItems,
  paginateRemoteEntries
} = require("../dist/sftp");
const { normalizeCompressionRequest } = require("../dist/sftp-jobs");
const { buildRemoteExtractCommand, normalizeArchiveFilenameEncoding, resolveArchiveFilenameEncoding } = require("../dist/sftp-operation-commands");

const read = file => fs.readFileSync(file, "utf8");

function names(result) {
  return result.entries.map((entry) => entry.name);
}

const fixtures = [
  { name: "z-folder", type: "dir", size: 0, mtime: 30 },
  { name: "a-folder", type: "dir", size: 0, mtime: 20 },
  { name: "file-10.txt", type: "file", size: 10, mtime: 10 },
  { name: "file-2.txt", type: "file", size: 10, mtime: 20 },
  { name: "other.log", type: "file", size: 5, mtime: 30 }
];

const defaults = normalizeRemoteDirectoryListOptions();
assert.equal(__remoteBackupVersionTimestamp("test.txt.bak-20260811204633706-f0f1abcd", "test.txt.bak-"), Date.UTC(2026, 7, 11, 20, 46, 33, 706));
assert.equal(__remoteBackupVersionTimestamp("test.txt.bak-legacy", "test.txt.bak-", 1234), 1234);
assert.deepEqual(defaults, { page:1, page_size:50, query:"", sort:"name", dir:"asc", refresh:false, recursive:false });
assert.equal(normalizeRemoteDirectoryListOptions({page_size:999}).page_size, 200);
assert.equal(normalizeRemoteDirectoryListOptions({refresh:"1"}).refresh, true);
assert.equal(normalizeRemoteDirectoryListOptions({recursive:"1"}).recursive, true);
assert.throws(() => normalizeRemoteDirectoryListOptions({page:0}), /页码必须是正整数/);
assert.throws(() => normalizeRemoteDirectoryListOptions({sort:"owner"}), /目录排序字段无效/);
assert.throws(() => normalizeRemoteDirectoryListOptions({dir:"sideways"}), /目录排序方向无效/);

const byName = paginateRemoteEntries(fixtures, {page:1, page_size:25, sort:"name", dir:"asc"});
assert.deepEqual(names(byName), ["a-folder", "z-folder", "file-2.txt", "file-10.txt", "other.log"]);
assert.equal(byName.total, 5);
assert.equal(byName.unfiltered_total, 5);
assert.equal(byName.total_pages, 1);

const bySizeDescending = paginateRemoteEntries(fixtures, {page:1, page_size:25, sort:"size", dir:"desc"});
assert.deepEqual(names(bySizeDescending).slice(0, 2), ["z-folder", "a-folder"], "目录在降序时也必须位于文件之前");
assert.deepEqual(names(bySizeDescending).slice(2), ["file-10.txt", "file-2.txt", "other.log"]);

const filtered = paginateRemoteEntries(fixtures, {page:1, page_size:25, query:"FILE", sort:"name", dir:"asc"});
assert.deepEqual(names(filtered), ["file-2.txt", "file-10.txt"]);
assert.equal(filtered.total, 2);
assert.equal(filtered.unfiltered_total, 5);

const many = Array.from({length: 215}, (_, index) => ({
  name: `item-${String(index + 1).padStart(3, "0")}`,
  type: "file",
  size: index,
  mtime: index
}));
const secondPage = paginateRemoteEntries(many, {page:2, page_size:50, sort:"mtime", dir:"asc"});
assert.equal(secondPage.entries.length, 50);
assert.equal(secondPage.entries[0].name, "item-051");
assert.equal(secondPage.page, 2);
assert.equal(secondPage.total_pages, 5);

const orderCache = new Map();
paginateRemoteEntries(many, {page:1, page_size:50, sort:"mtime", dir:"asc"}, orderCache);
paginateRemoteEntries(many, {page:2, page_size:50, sort:"mtime", dir:"asc"}, orderCache);
assert.equal(orderCache.size, 1, "同一目录的后续分页必须复用已经排好的条目顺序");

const clampedPage = paginateRemoteEntries(many, {page:99, page_size:50, sort:"mtime", dir:"asc"});
assert.equal(clampedPage.page, 5);
assert.equal(clampedPage.entries.length, 15);
assert.equal(clampedPage.entries[0].name, "item-201");

const empty = paginateRemoteEntries([], {page:8, page_size:25});
assert.deepEqual(empty, {entries:[], page:1, page_size:25, total:0, total_pages:1, unfiltered_total:0});

const recursiveCommand = __buildRemoteRecursiveDirectoryEntriesCommand();
assert.match(recursiveCommand, /find \. ! -name \./);
assert.match(recursiveCommand, /\.terma-recycle-bin/);
assert.match(recursiveCommand, /\.terma-upload-\*\.part/);

const cacheExpiry = Date.now() + 60 * 1000;
__cacheDirectorySnapshot(9001, ".", {path:"/home/test", entries:fixtures, expires_at:cacheExpiry});
assert.equal(__cachedDirectorySnapshot(9001, ".")?.path, "/home/test", "请求路径应命中规范路径快照");
assert.equal(__cachedDirectorySnapshot(9001, "/home/test")?.entries.length, fixtures.length, "规范路径应命中同一快照");
__cacheDirectorySnapshot(9002, ".", {path:"/home/other", entries:[], expires_at:cacheExpiry});
invalidateRemoteDirectoryCache(9001);
assert.equal(__cachedDirectorySnapshot(9001, "."), null, "连接级失效应清除请求路径别名");
assert.equal(__cachedDirectorySnapshot(9001, "/home/test"), null, "连接级失效应清除规范路径快照");
assert.equal(__cachedDirectorySnapshot(9002, ".")?.path, "/home/other", "连接级失效不能影响其他连接");
invalidateRemoteDirectoryCache(9002);

__cacheDirectorySnapshot(9003, ".", {path:"/expired", entries:fixtures, expires_at:Date.now() - 1});
assert.equal(__cachedDirectorySnapshot(9003, "."), null, "过期快照不能继续返回");

const frontendRoot=path.join(root,"frontend","src","features","files","sftp");
const frontendSources=fs.readdirSync(frontendRoot).filter(file=>/\.ts$/.test(file)).map(file=>read(path.join(frontendRoot,file)));
const sftpFrontendSource=[...frontendSources,readFrontendDomain(root,"sftp")].join("\n");
const directoryLoaderSource=read(path.join(frontendRoot,"directory-loader.ts"));
const directoryCacheSource=read(path.join(frontendRoot,"directory-cache.ts"));
const directoryRequestsSource=read(path.join(frontendRoot,"directory-requests.ts"));
const directoryNavigationSource=read(path.join(frontendRoot,"directory-navigation.ts"));
const taskServiceSource=read(path.join(frontendRoot,"sftp-task-service.ts"));
const editorRuntimeSource=read(path.join(frontendRoot,"editor-runtime.ts"));
const directoryState=loadFrontendService("frontend/src/features/files/sftp/directory-state.ts");
const sftpFileOperations=loadFrontendService("frontend/src/features/files/sftp/file-operations.ts");
assert.equal(directoryState.joinRemotePath("/", "Users"), "/Users");
assert.equal(directoryState.joinRemotePath("/Users", "demo"), "/Users/demo");
assert.equal(directoryState.parentRemotePath("/"), "/");
assert.equal(directoryState.parentRemotePath("/Users"), "/");
assert.equal(directoryState.parentRemotePath("relative"), ".");
assert.match(directoryNavigationSource, /histories\.get\(key\)===record&&record\.revision===revision/, "目录历史回退必须忽略旧请求和已释放标签");
assert.match(directoryNavigationSource, /record\.index=record\.committedIndex/, "目录加载失败时必须恢复最后成功显示的 SFTP 历史游标");
assert.match(directoryLoaderSource, /runtime\.state=\{\.\.\.previous,loading:false,requestSeq:sequence\}/, "目录加载失败时必须恢复原 SFTP 目录状态");
assert.match(directoryCacheSource, /if\(!source\?\.connectionId\|\|source\.loading\)return null/, "加载中的 SFTP 占位状态不能写入连接级目录缓存");
assert.match(read(path.join(frontendRoot,'page-lifecycle.ts')), /cached&&!cached\.needsReload[\s\S]*?port\.restoreCache\(cached,runtime\)/, "标记为需要重载的 SFTP 缓存不能当作已完成目录恢复");
assert.match(directoryRequestsSource, /const shared=new Map<string,Promise<SftpDirectoryPage>>\(\)/, "SFTP 前端必须共享相同目录分页请求");
assert.match(directoryRequestsSource, /while\(active<3&&queue\.length\)/, "快速连续打开目录时必须限制共享 SSH 上的活跃请求数");
assert.match(directoryRequestsSource, /pending=schedule\(\(\)=>port\.read\(url\)\)\.finally/, "共享 SFTP 目录请求必须通过有界队列并在完成后自动释放");
assert.match(taskServiceSource, /if \(refreshPromise\) \{ refreshAgain = true; return refreshPromise/, "并发任务刷新必须共享请求链并保留尾随刷新");
assert.match(read(path.join(root,'frontend/src/entries/about-embed.ts')), /refreshJobs: age => taskWorkspace\.runtime\.stale\(age\)/, "普通 SFTP 激活必须调用任务服务的新鲜状态检查");
assert.match(read(path.join(frontendRoot,"directory-refresh.ts")), /try \{ await port\.refresh\(key\); \}[\s\S]*finally \{ active = ''; flush\(\); \}/, "任务完成后的目录刷新必须等待当前请求结束再处理队列；并发行为另由运行时回归验证");
const taskCenterVue = fs.readFileSync(path.join(root, "frontend", "src", "features", "quick", "TaskCenter.ts"), "utf8");
assert.match(taskCenterVue, /visible\.map\(\s*job\s*=>\s*h\(Fragment,\s*\{\s*key:\s*job\.id\s*\}/, "任务轮询必须通过稳定 Vue key 更新任务行");
assert.match(taskCenterVue, /paintQuickView\(host, content\)/, "任务中心必须由 Vue keyed patch 保留未变化的 DOM 行");
assert.match(read(path.join(frontendRoot,"entry-actions-workspace.ts")), /options\.encoding \|\| connection\?\.sftp_filename_encoding \|\| 'utf8'/, "归档文件名编码未设置时必须使用 UTF-8");
assert.match(read(path.join(frontendRoot,"entry-actions-workspace.ts")), /options\.encoding \|\| connection\?\.sftp_filename_encoding/, "归档编码下拉框必须跟随当前连接编码");

const sftpBackendSource = fs.readFileSync(path.join(root, "src", "sftp.ts"), "utf8");
const sftpSessionSource = fs.readFileSync(path.join(root, "src", "sftp-session.ts"), "utf8");
const sftpRouteSource = fs.readFileSync(path.join(root, "src", "routes", "sftp-transfer-routes.ts"), "utf8");
const iconv = require("iconv-lite");
const nativeFixture = __mapNativeSftpEntries({sftp_filename_encoding:"utf8"}, "/srv/data", [
  {filename:"folder", attrs:{mode:0o040755, size:0, mtime:20, uid:1000, gid:1000}},
  {filename:"file.txt", attrs:{mode:0o100644, size:42, mtime:10, uid:1000, gid:1000}},
  {filename:".terma-recycle-bin", attrs:{mode:0o040755, size:0, mtime:30, uid:1000, gid:1000}}
]);
assert.deepEqual(nativeFixture.map(entry => [entry.name, entry.type, entry.size, entry.mode]), [
  ["folder", "dir", 0, "755"],
  ["file.txt", "file", 42, "644"]
], "native SFTP attributes must map to the existing directory entry contract");
const gbkNameBytes = iconv.encode("中文.txt", "gbk");
const gbkFixture = __mapNativeSftpEntries({sftp_filename_encoding:"gbk"}, "/srv/data", [
  {filename:gbkNameBytes.toString("utf8"), filename_bytes:gbkNameBytes, attrs:{mode:0o100644, size:7, mtime:20, uid:1000, gid:1000}}
]);
assert.equal(gbkFixture[0].name, "中文.txt", "GBK 原始文件名必须按连接编码解码");
assert.deepEqual(Buffer.from(gbkFixture[0].path_bytes_b64, "base64").subarray(-gbkNameBytes.length), gbkNameBytes, "GBK 路径必须保留原始文件名字节");
const patchScript = path.join(root, "scripts", "patch-ssh2-sftp-raw.js");
require("node:child_process").execFileSync(process.execPath, [patchScript]);
require("node:child_process").execFileSync(process.execPath, [patchScript]);
const patchedSftpSource = fs.readFileSync(path.join(root, "node_modules", "ssh2", "lib", "protocol", "SFTP.js"), "utf8");
assert.match(patchedSftpSource, /filenameBytes/, "ssh2 原始文件名补丁必须保留 filenameBytes");
assert.match(patchedSftpSource, /filename_bytes: filenameBytes/, "ssh2 原始文件名补丁必须输出 filename_bytes");
assert.match(sftpBackendSource, /readSftpDirectory\(connectionId, dir, \{resolveSymlinks:true, signal\}\)/, "normal SFTP browsing must use the native directory channel");
assert.match(sftpSessionSource, /channel\.readdir\(remotePath/, "native SFTP browsing must issue READDIR instead of a remote shell");
assert.match(sftpSessionSource, /SFTP_DIRECTORY_CHANNEL_IDLE_TTL_MS/, "目录浏览必须保留可复用的空闲 SFTP 子通道");
assert.match(sftpSessionSource, /acquireSftpDirectoryChannel\(connectionId, options\.signal\)/, "目录浏览必须从连接级子通道池借用通道");
assert.match(sftpSessionSource, /releaseSftpDirectoryChannel\(lease, reusable\)/, "目录读取结束后必须归还或关闭租用的子通道");
assert.match(sftpSessionSource, /sftpStatCancellable\(/, "目录读取取消必须覆盖符号链接元数据请求");
assert.match(sftpRouteSource, /request\.once\("aborted", abort\)/, "SFTP directory requests must abort when the browser cancels them");
assert.match(sftpRouteSource, /signal:abortController\.signal/, "SFTP directory cancellation must reach the backend reader");
assert.match(sftpBackendSource, /await yieldSftpWork\(\)/, "大目录元数据解析必须分批让出共享事件循环");
assert.match(sftpBackendSource, /snapshot\.page_orders \|\| \(snapshot\.page_orders = new Map\(\)\)/, "目录分页必须复用排序结果");
assert.match(sftpBackendSource, /request\.waiters\.add\(waiter\)/, "共享目录快照必须按等待者跟踪取消订阅");
assert.match(sftpBackendSource, /if \(!request\.waiters\.size && !request\.done\) request\.cancel\?\.\(\)/, "仅当没有等待者时才取消底层目录读取");
assert.match(directoryLoaderSource, /port\.request\(id,params,controller\.signal\)/, "SFTP 标签目录读取必须复用共享请求并保留标签级取消");
assert.match(directoryRequestsSource, /port\.read\(url,signal\)/, "过期 SFTP 搜索必须把 AbortSignal 传给实际 fetch");
assert.match(read(path.join(root,"frontend/src/entries/about-embed.ts")), /session: id => api\(`\/api\/connections\/\$\{id\}\/sftp\/session`, \{skipSftpConnect:true\}\)/, "目录查询失败后必须核对持久 SFTP 会话状态");
assert.match(directoryLoaderSource, /port\.connected\(id,connected\?'connected':'disconnected'/, "查询失败但会话仍在线时不能误报 SFTP 连接断开");
const byteSafeQueryCommand = __buildRemotePagedDirectoryEntriesCommand({query:"艺", sort:"name"});
assert.match(byteSafeQueryCommand, /LC_ALL=C grep -a -F -i -- "\$TERMA_QUERY"/, "分页搜索必须按字节处理混合编码文件名，不能输出二进制匹配提示");
const byteSafeMetadataCommand = __buildRemotePagedDirectoryEntriesCommand({query:"艺", sort:"size"});
assert.match(byteSafeMetadataCommand, /LC_ALL=C awk -F "\$TERMA_TAB"/, "元数据排序搜索必须在字节安全的区域设置下匹配文件名");
assert.match(sftpFrontendSource, /jumpPage:\s*\(value: unknown\) => directory\.jump\(key, value\)/, "SFTP 页码跳转由目录导航按标签处理");
assert.doesNotMatch(sftpFrontendSource, /class:\s*'sftp-page-jump'/, "SFTP 连续滚动列表不再显示页码跳转控件");
assert.match(sftpFrontendSource, /run\('scrollPage', window\.missingPage\)/, "SFTP 只为可视范围补取缺失的数据页");
assert.match(sftpFrontendSource, /event\.ctrlKey.*event\.deltaY/s, "图片预览必须支持 Ctrl 加滚轮缩放");
assert.match(sftpFrontendSource, /event\.key\.toLowerCase\(\) === "f"/, "SVG 预览必须支持 Ctrl+F 搜索");
assert.match(sftpFrontendSource, /sanitizeSftpSvgDocument/, "SVG 预览必须在渲染前清理不安全内容");
const svgEngineSource = read(path.join(root, 'frontend/src/features/files/sftp/svg-engine.ts'));
assert.match(svgEngineSource, /export function svgHasUnsafeCssResource/, "SVG 清理必须保留内部渐变、滤镜和裁剪引用并阻止外部资源");
assert.match(svgEngineSource, /'animate', 'set', 'animatetransform', 'animatemotion'/, "SVG 清理必须移除 SMIL 动画节点");
assert.match(svgEngineSource, /forbidden\.has\(element\.localName\.toLowerCase\(\)\)/, "按规范化节点名检查 SVG 动画");
for (const file of ["image-preview.ts", "editor-runtime.ts", "svg-export.ts"])
  assert.match(read(path.join(frontendRoot, file)), /import\s*\{[^}]*\bsanitizeSvgDocument\b[^}]*\}\s*from ['"]\.\/svg-engine['"]/s,
    file + " 必须复用同一 SVG 清理入口");
assert.doesNotMatch(sftpFrontendSource, /onclick="downloadSftp\(/, "图片预览下载必须使用事件绑定而不是内联脚本");
assert.match(sftpFrontendSource, /sftp-svg-match-marker/, "SVG 搜索结果必须显示独立定位标记");
assert.match(sftpFrontendSource, /downloadSftpSvgAsPdf/, "SVG 预览必须提供矢量 PDF 导出");
assert.match(sftpFrontendSource, /createSftpSvgPdfBlob/, "SVG PDF 导出必须在浏览器中生成 PDF");
assert.match(sftpFrontendSource, /stripSftpSvgPdfFontDeclarations/, "SVG PDF 导出必须对不兼容字体声明提供兼容重试");
assert.match(sftpFrontendSource, /stripSftpSvgPdfStyles/, "SVG PDF 导出必须对仍不兼容的样式提供最终兼容重试");
assert.match(sftpFrontendSource, /loadExternalStyleSheets: false/, "SVG PDF 导出不得加载外部样式表");
assert.match(sftpFrontendSource, /pdf\.output\("blob"\)/, "SVG PDF 导出必须下载生成的 Blob");
assert.match(sftpFrontendSource, /orientation: exportDimensions\.width >= exportDimensions\.height \? "landscape" : "portrait"/, "SVG PDF 页面方向必须跟随画布比例");
assert.match(sftpFrontendSource, /id: 'sftpImageExportPdf'/, "SVG 预览必须显示导出 PDF 操作");
assert.match(sftpFrontendSource, /'sftpImageColorMode'/, "SVG 预览必须提供带文字的反色模式选择");
assert.match(sftpFrontendSource, /\"invert-mono\"[\s\S]*\"invert-bw\"[\s\S]*\"invert-color\"/, "SVG 预览必须同时支持黑白反转、黑白模式和全局反转");
assert.match(sftpFrontendSource, /options\.blackWhiteTarget === "white" \? 255 : 0/, "SVG 黑白模式必须输出纯黑或纯白，而不是灰阶");
assert.match(sftpFrontendSource, /function sftpSvgPdfBackgroundElements\(/, "SVG 黑白模式必须识别全画布背景，避免背景与前景同时变成白色");
assert.match(sftpFrontendSource, /function sftpSvgPdfHasLocalDarkSurface\(/, "SVG 黑白模式必须保留深色图形上的白色细节");
assert.match(sftpFrontendSource, /function sftpSvgPdfBoundsOverlapDetail\(/, "SVG 黑白模式的白色细节判断必须基于几何重叠");
assert.match(sftpFrontendSource, /const preservedView = \{/, "SVG 颜色模式切换必须保存预览视图状态");
assert.match(sftpFrontendSource, /viewport\.scrollLeft = preservedView\.scrollLeft/, "SVG 颜色模式切换必须恢复横向滚动位置");
assert.match(sftpFrontendSource, /viewport\.scrollTop = preservedView\.scrollTop/, "SVG 颜色模式切换必须恢复纵向滚动位置");
assert.match(sftpFrontendSource, /sftp-svg-search-controls/, "SVG 搜索输入框必须与上下匹配按钮组成紧凑操作组");
assert.match(sftpFrontendSource, /createSftpSvgDownloadBlob/, "反色 SVG 下载必须生成转换后的矢量文件");
assert.match(sftpFrontendSource, /downloadSftpSvgWithColorMode/, "SVG 下载必须跟随当前反色模式");
assert.doesNotMatch(sftpFrontendSource, /canvas\.toDataURL|toDataURL\(/, "SVG PDF 导出不得退化为截图或栅格导出");
assert.match(read(path.join(root, 'frontend/src/features/files/sftp/entry-actions-workspace.ts')), /case 'pdf': return preview\.pdf\(id, path\)/, "SVG 右键菜单必须通过预览服务提供 PDF 导出入口");
assert.match(read(path.join(root, "public", "index.html")), /vendor\/jspdf\/jspdf\.umd\.min\.js/);
assert.match(read(path.join(root, "public", "index.html")), /vendor\/svg2pdf\/svg2pdf\.umd\.min\.js/);
assert.match(sftpFrontendSource, /loadSftpSvgPdfFontBinary/);
assert.match(sftpFrontendSource, /addFileToVFS\(SFTP_SVG_PDF_FONT_FILE/);
assert.match(sftpFrontendSource, /font-family\", SFTP_SVG_PDF_FONT_NAME/);
assert.match(sftpFrontendSource, /sftpSvgPdfFlattenSymbols/);
assert.match(sftpFrontendSource, /The <use> transform is applied in the parent coordinate system/);
assert.match(sftpFrontendSource, /sftpSvgPdfExpandViewBox/);
assert.match(sftpFrontendSource, /sftpSvgPdfContentBounds/);
assert.ok(fs.existsSync(path.join(root, "public", "fonts", "NotoSansSC-Regular.ttf")), "SVG PDF 导出必须随应用提供中文字体");
assert.match(sftpFrontendSource, /sftpImagePreviewFullscreen/, "图片预览必须记住全屏状态");
assert.match(sftpFrontendSource, /const sourceViewBoxValid =/, "SVG 预览必须识别源文件提供的有效 viewBox");
assert.match(sftpFrontendSource, /const shouldMeasureBounds = !sourceViewBoxValid/, "复杂 SVG 不能用不可靠的 getBBox 覆盖源 viewBox");
assert.match(sftpFrontendSource, /if \(!sourceViewBoxValid && extent/, "SVG 内容边界测量只能作为无 viewBox 文件的兜底");
assert.match(svgEngineSource, /const styles: string\[\] = \[\]/, "SVG 内嵌样式必须先脱离 XML 解析，避免触发内联 CSP");
assert.ok(svgEngineSource.indexOf('styles.push(String(css)); return') < svgEngineSource.indexOf('new DOMParser().parseFromString(source'), "SVG 解析前必须提取并移除源 style 节点");
assert.match(svgEngineSource, /filter\(css => css && !svgHasUnsafeCssResource\(css\)\)/, "保存的内嵌样式必须经过资源过滤");
assert.match(sftpFrontendSource, /__termaEmbeddedStyles/, "SVG 内嵌样式必须保存为清理后的 Shadow DOM 样式来源");
assert.match(sftpFrontendSource, /mode === "original" \? embeddedStyles : sftpSvgPdfInvertCss\(embeddedStyles, mode\)/, "SVG 控件和连接线必须继续使用清理后的源样式，并随颜色模式转换");
const appCssSource = fs.readFileSync(path.join(root, "public", "app.css"), "utf8");
assert.match(appCssSource, /\.sftp-image-modal \{[^}]*height:min\(760px,calc\(100dvh - 32px\)\)/, "SVG 预览外层窗口必须使用独立固定高度");
assert.match(appCssSource, /\.sftp-image-preview \{[^}]*min-height:0[^}]*overflow:auto/, "SVG 内部缩放必须限制在滚动预览区域内");
assert.match(fs.readFileSync(path.join(root,"frontend/src/features/files/sftp/editor-runtime.ts"),"utf8"), /sftpFloatingEditorShelfItem/, "浮动编辑器必须支持最小化暂存栏");
const pageLifecycleSource=read(path.join(frontendRoot,'page-lifecycle.ts'));
assert.match(pageLifecycleSource, /previous\.detachedView=detached/, "SFTP 标签切换必须保留已渲染目录视图");
assert.match(pageLifecycleSource, /view\.appendChild\(runtime\.detachedView\.firstChild\)/, "SFTP 标签返回时必须复用原目录节点");
assert.match(editorRuntimeSource, /if \(!modal\.contains\(event\.target instanceof Node\?event\.target:null\).*?event\.stopPropagation\(\)/s, "编辑器内 Ctrl+F 由编辑器拦截且不穿透到 SFTP 全局搜索");
assert.match(sftpFrontendSource, /root\.style\.overflow = "visible"/, "SVG 预览不能用 hidden 溢出裁剪内容");
const sftpColumnSource = read(path.join(frontendRoot,"column-layout.ts"));
assert.match(sftpColumnSource, /SFTP_COLUMN_MIN_PIXELS = 3/, "SFTP 列宽下限应为 3px");
assert.match(sftpColumnSource, /const currentMin = SFTP_COLUMN_MIN_PIXELS/, "SFTP 列宽拖动应使用 3px 下限");
assert.match(sftpColumnSource, /total < currentMin \+ nextMin/, "SFTP 相邻列拖动必须同时满足两列最小宽度");

const permission = normalizeRemotePermissionRequest(["/srv/a b", "/srv/a b"], "640", true, "www", "www");
assert.deepEqual(permission, {paths:["/srv/a b"], mode:"640", recursive:true, owner:"www", group:"www"});
const permissionCommand = buildRemotePermissionCommand({paths:["/srv/a b", "/srv/o'k"], mode:"640", recursive:true, owner:"www", group:"www"});
assert.match(permissionCommand, /chown -R 'www:www' '\/srv\/a b' '\/srv\/o'\\''k'/);
assert.match(permissionCommand, /chmod -R 640 '\/srv\/a b' '\/srv\/o'\\''k'/);
assert.doesNotMatch(permissionCommand, /(?:^|\s)--(?:\s|$)/, "macOS/BSD chmod 和 chown 不支持 GNU 的 -- 参数");

const dashedRelativePermission = buildRemotePermissionCommand({paths:["-danger", "folder/file.txt"], mode:"600", recursive:false});
assert.match(dashedRelativePermission, /'\.\/-danger'/, "破折号开头的相对路径必须加上 .\/，避免被识别为命令参数");
assert.match(dashedRelativePermission, /chmod 600 '\.\/-danger' '\.\/folder\/file\.txt'/);
assert.doesNotMatch(dashedRelativePermission, /(?:^|\s)--(?:\s|$)/);

const ownerOnlyPermission = buildRemotePermissionCommand({paths:["/srv/app"], mode:"750", recursive:false, owner:"deploy"});
assert.match(ownerOnlyPermission, /chown 'deploy' '\/srv\/app'/);
assert.doesNotMatch(ownerOnlyPermission, /chgrp/);
assert.match(ownerOnlyPermission, /chmod 750 '\/srv\/app'/);

const groupOnlyPermission = buildRemotePermissionCommand({paths:["/srv/shared"], mode:"770", recursive:true, group:"staff"});
assert.match(groupOnlyPermission, /chgrp -R 'staff' '\/srv\/shared'/);
assert.doesNotMatch(groupOnlyPermission, /chown/);
assert.match(groupOnlyPermission, /chmod -R 770 '\/srv\/shared'/);
assert.doesNotMatch(groupOnlyPermission, /(?:^|\s)--(?:\s|$)/);
assert.throws(() => normalizeRemotePermissionRequest(["/"], "755", true), /不能对根目录/);
assert.throws(() => normalizeRemotePermissionRequest(["folder/.."], "755", true), /不能对根目录或当前目录/);
assert.throws(() => normalizeRemotePermissionRequest(["/srv/a"], "0755"), /三位八进制/);
assert.throws(() => normalizeRemotePermissionRequest(["/srv/a"], "755", false, "www;id"), /所有者格式无效/);

const createFile = buildRemoteCreateFileCommand("  folder\\nested/./new file.txt  ");
assert.equal(createFile.path, "folder/nested/new file.txt");
assert.match(createFile.command, /^if \[ -e 'folder\/nested\/new file\.txt' \] \|\| \[ -L 'folder\/nested\/new file\.txt' \]; then /);
assert.match(createFile.command, /'目标文件已存在' >&2; exit 1; fi; : > 'folder\/nested\/new file\.txt'$/);

const quotedCreateFile = buildRemoteCreateFileCommand("folder/o'k.txt");
assert.equal(quotedCreateFile.path, "folder/o'k.txt");
assert.match(quotedCreateFile.command, /'folder\/o'\\''k\.txt'/, "新建文件路径必须经过 shell 安全引用");
assert.equal((quotedCreateFile.command.match(/'folder\/o'\\''k\.txt'/g) || []).length, 3, "存在性检查和创建命令必须使用同一安全路径");

assert.throws(() => buildRemoteCreateFileCommand("/"), /新建文件路径无效/);
assert.throws(() => buildRemoteCreateFileCommand(".."), /新建文件路径无效/);
assert.throws(() => buildRemoteCreateFileCommand("../outside.txt"), /新建文件路径无效/);
assert.throws(() => buildRemoteCreateFileCommand("folder/../../outside.txt"), /新建文件路径无效/);
assert.throws(() => buildRemoteCreateFileCommand("folder/"), /文件名不能以斜杠结尾/);

const directorySizeCommand = buildRemoteDirectorySizeCommand("/srv/a b/o'k", null, "0123456789abcdef");
assert.match(directorySizeCommand, /TERMA_TARGET='\/srv\/a b\/o'\\''k'/, "目录大小路径必须经过 shell 安全引用");
assert.match(directorySizeCommand, /stat -c '%s'/, "Linux 和 BusyBox 应使用 GNU stat 字节数");
assert.match(directorySizeCommand, /stat -f '%z'/, "macOS 和 BSD 应使用 BSD stat 字节数");
assert.match(directorySizeCommand, /find "\$TERMA_TARGET" -type f/, "目录大小必须递归统计普通文件");
assert.match(directorySizeCommand, /\[ ! -r "\$TERMA_TARGET" \] \|\| \[ ! -x "\$TERMA_TARGET" \].*__TERMA_DIRECTORY_PERMISSION_DENIED__/, "目录大小读取必须在遍历前报告顶层目录权限失败");
assert.match(directorySizeCommand, /2>\/dev\/null.*__TERMA_DIRECTORY_CONTENT_UNREADABLE__/, "目录大小遍历失败时必须隐藏远端本地化错误并返回 ASCII 标记");
assert.match(directorySizeCommand, /__TERMA_DIRECTORY_NOT_FOUND__/, "目录大小读取必须区分目录不存在");
assert.match(directorySizeCommand, /__TERMA_DIRECTORY_SIZE_UNSUPPORTED__/, "目录大小读取必须使用固定标记报告 stat 不兼容");
assert.match(directorySizeCommand, /\.terma-size-0123456789abcdef/, "临时统计文件名应可预测且会由 trap 清理");
assert.doesNotMatch(directorySizeCommand, /\bdu\b/, "目录大小应汇总精确文件字节数，不能使用按块取整的 du");
assert.throws(() => buildRemoteDirectorySizeCommand(""), /远程目录路径无效/);
assert.throws(() => buildRemoteDirectorySizeCommand("bad\0path"), /远程目录路径无效/);

const directoryEntriesCommand = __buildRemoteDirectoryEntriesCommand();
assert.match(directoryEntriesCommand, /\[ -L "\$entry" \]/, "目录列表必须识别符号链接");
assert.match(directoryEntriesCommand, /stat -L -c "%s %Y %a %U %G"/, "GNU stat 必须展示链接目标的真实元数据");
assert.match(directoryEntriesCommand, /stat -L -f "%z %m %Lp %Su %Sg"/, "BSD stat 必须展示链接目标的真实元数据");
assert.match(directoryEntriesCommand, /terma_link_size/, "目录列表必须保留链接本身大小以解释显示差异");
assert.match(directoryEntriesCommand, /\.terma-recycle-bin/);
assert.match(directoryEntriesCommand, /\.tunneldesk-recycle-bin/);
assert.match(directoryEntriesCommand, /\.terma-upload-\*\.part/);
assert.match(directoryEntriesCommand, /\.tunneldesk-upload-\*\.part/);
assert.match(directoryEntriesCommand, /__TERMA_PAGED_DIRECTORY__/, "大型目录必须在逐项 stat 前切换到分页读取");
const protectedDirectoryCommand = __buildRemoteDirectoryReadCommand("'/root'", "printf '%s\\n' '__TERMA_DIRECTORY_V1__'; printf '%s\\n' \"$(pwd)\"");
assert.match(protectedDirectoryCommand, /terma_directory='\/root'/, "目录读取必须先保存经过安全引用的目标路径");
assert.match(protectedDirectoryCommand, /\[ ! -x "\$terma_directory" \].*__TERMA_DIRECTORY_PERMISSION_DENIED__/, "目录读取必须用 ASCII 标记报告权限失败，不能依赖远端错误编码");
assert.match(protectedDirectoryCommand, /cd "\$terma_directory" \|\| \{.*__TERMA_DIRECTORY_ACCESS_FAILED__.*\}; \{ .*; \}$/, "目录枚举必须整体受 cd 成功条件约束");
assert.equal(__shouldFallbackToPagedDirectoryRead(new Error("远程文件操作超时")), true);
assert.equal(__shouldFallbackToPagedDirectoryRead(new Error("cd: /root: Permission denied")), false, "权限错误不能回退后继续枚举原目录");
const normalizedPermissionError = __normalizeRemoteDirectoryReadError(new Error("cd: /root: 权限不够"), "/root");
assert.equal(normalizedPermissionError.message, "没有权限访问远程目录：/root");
assert.equal(normalizedPermissionError.code, "SFTP_DIRECTORY_PERMISSION_DENIED");
assert.equal(normalizedPermissionError.statusCode, 403);
const normalizedGarbledPermissionError = __normalizeRemoteDirectoryReadError(new Error("__TERMA_DIRECTORY_PERMISSION_DENIED__\n/bin/sh: ???"), "/root");
assert.equal(normalizedGarbledPermissionError.message, "没有权限访问远程目录：/root");
assert.equal(normalizedGarbledPermissionError.code, "SFTP_DIRECTORY_PERMISSION_DENIED");
assert.equal(normalizedGarbledPermissionError.statusCode, 403);
const normalizedUnreadableSizeError = __normalizeRemoteDirectoryReadError(new Error("__TERMA_DIRECTORY_CONTENT_UNREADABLE__\nfind: ???"), "/srv/data");
assert.equal(normalizedUnreadableSizeError.message, "目录存在无法读取的内容，未返回不完整大小");
assert.equal(normalizedUnreadableSizeError.code, "SFTP_DIRECTORY_CONTENT_UNREADABLE");
assert.equal(normalizedUnreadableSizeError.statusCode, 403);
const normalizedUnsupportedSizeError = __normalizeRemoteDirectoryReadError(new Error("__TERMA_DIRECTORY_SIZE_UNSUPPORTED__"), "/srv/data");
assert.equal(normalizedUnsupportedSizeError.message, "远程系统缺少兼容的 stat 命令");
assert.equal(normalizedUnsupportedSizeError.code, "SFTP_DIRECTORY_SIZE_UNSUPPORTED");
const normalizedMissingDirectoryError = __normalizeRemoteDirectoryReadError(new Error("__TERMA_DIRECTORY_NOT_FOUND__"), "/missing");
assert.equal(normalizedMissingDirectoryError.message, "远程目录不存在：/missing");
assert.equal(normalizedMissingDirectoryError.code, "SFTP_DIRECTORY_NOT_FOUND");
assert.equal(normalizedMissingDirectoryError.statusCode, 404);

const parsedDirectory = __parseRemoteDirectoryOutput([
  "__TERMA_DIRECTORY_V1__",
  "/home/ha2",
  ".history\\tf\\t0 1721289951 640 ha2 ha2\\t0\\t0\\t0"
].join("\n"));
assert.equal(parsedDirectory.path, "/home/ha2");
assert.equal(parsedDirectory.rows.length, 1);
assert.throws(
  () => __parseRemoteDirectoryOutput(".history\\tf\\t0 1721289951 640 ha2 ha2\\t0\\t0\\t0\n.config\\td"),
  /远程目录响应格式无效/,
  "文件元数据不能被当成当前目录路径"
);

const parsedPagedDirectory = __parseRemotePagedDirectoryOutput([
  "__TERMA_DIRECTORY_V1__",
  "/home/ha2",
  "80",
  "80",
  ".history\\tf\\t0\\t1721289951\\t640\\tha2\\tha2\\t0\\t0\\t0"
].join("\n"));
assert.equal(parsedPagedDirectory.path, "/home/ha2");
assert.equal(parsedPagedDirectory.total, 80);
assert.equal(parsedPagedDirectory.unfilteredTotal, 80);
assert.throws(
  () => __parseRemotePagedDirectoryOutput("__TERMA_DIRECTORY_V1__\n/home/ha2\n.history\\tf\n80"),
  /分页响应格式无效/,
  "分页数量行损坏时必须拒绝响应"
);
const sftpSource = fs.readFileSync(path.join(root, "src", "sftp.ts"), "utf8");
assert.match(sftpSource, /listRemoteDirPaged/, "大型目录应在目录命令超时后使用分页目录读取");
assert.match(sftpSource, /buildRemotePagedDirectoryEntriesCommand/, "大型目录读取必须在远端限制返回行数");
const largeDirectoryMetadataCommand = __buildRemotePagedDirectoryEntriesCommand({page:2, page_size:50, sort:"mtime", dir:"desc"});
assert.match(largeDirectoryMetadataCommand, /__TERMA_DIRECTORY_V1__/, "分页目录响应必须包含不可与文件名混淆的协议头");
assert.match(largeDirectoryMetadataCommand, /-printf '%f\\t%y\\t%s\\t%T@\\t%m\\t%u\\t%g/, "GNU find 应批量读取大型目录元数据，避免逐项启动 stat");
assert.match(largeDirectoryMetadataCommand, /terma_emit_all_metadata/, "大小和时间排序必须保留完整元数据");
assert.match(largeDirectoryMetadataCommand, /-k2,2nr/, "大型目录按大小或时间降序时必须在远端完成数值排序");
assert.doesNotMatch(sftpSource, /metadata_fallback:true/, "大型目录不能通过丢弃大小、时间和权限来提速");

const readLinkedFileCommand = __buildReadRemoteBinaryCommand("/vmlinuz", 5 * 1024 * 1024);
assert.match(readLinkedFileCommand, /stat -L -c "%s"/, "打开前必须读取 GNU 链接目标真实大小");
assert.match(readLinkedFileCommand, /stat -L -f "%z"/, "打开前必须读取 BSD 链接目标真实大小");
assert.match(readLinkedFileCommand, /符号链接本身为 %s B，目标文件实际为 %s B/, "超限提示必须解释链接大小与目标大小");
assert.match(readLinkedFileCommand, /head -c 5242881 "\$TERMA_TARGET"/, "通过大小检查后仍要做有界读取");

assert.match(sftpSource, /const FILE_READ_SHELL = "\/bin\/sh -s";/, "读取脚本由标准输入交给固定的 POSIX Shell");
assert.match(sftpSource, /runRemoteCommand\(connection, FILE_READ_SHELL, fileReadScript\(command\), timeoutMs\)/, "登录 Shell 不解释内含路径的读取脚本");

const streamedOpenCommand = __buildStreamRemoteOpenCommand("/srv/data/report.txt", 50 * 1024 * 1024);
assert.match(streamedOpenCommand, /TERMA_OPEN_READY:%s:%s:%s/, "stream open must return bounded size metadata first");
assert.match(streamedOpenCommand, /TERMA_LIMIT=52428800/, "stream open must enforce the configured limit remotely");
assert.match(streamedOpenCommand, /head -c "\$TERMA_SIZE" < "\$TERMA_TARGET"/, "stream open must stop at the initial size when a live file keeps growing");
assert.match(streamedOpenCommand, /\[ ! -f "\$TERMA_TARGET" \]/, "stream open must reject directories and device files");

const recycleId = "m1abcd23-0123456789abcdef";
const recycleDeletedAt = 1784567890123;
const recyclePath = "/srv/data/o'k 文件.txt";
const recycleCommand = buildRecycleRemotePathCommand(recyclePath, recycleId, recycleDeletedAt);
assert.match(recycleCommand, /\.terma-recycle-bin/);
assert.doesNotMatch(recycleCommand, /\.tunneldesk-recycle-bin/);
assert.match(recycleCommand, /\$terma_root\/items/);
assert.match(recycleCommand, /'\/srv\/data\/o'\\''k 文件\.txt'/, "回收站移动命令必须安全引用特殊路径");
assert.match(recycleCommand, new RegExp(Buffer.from(recyclePath, "utf8").toString("base64")));
assert.match(recycleCommand, new RegExp(String(recycleDeletedAt)));
assert.match(recycleCommand, /if mv .*payload/);

const parsedRecycleItems = parseRemoteRecycleItems([
  `m1abcd23-0123456789abcdef\t${Buffer.from("/srv/较早.txt").toString("base64")}\t100\tfile\ttunneldesk`,
  `m1abcd24-fedcba9876543210\t${Buffer.from("/srv/目录 空格").toString("base64")}\t200\tdir\tterma`
].join("\n"));
assert.equal(parsedRecycleItems.length, 2);
assert.equal(parsedRecycleItems[0].original_path, "/srv/目录 空格");
assert.equal(parsedRecycleItems[0].name, "目录 空格");
assert.equal(parsedRecycleItems[0].type, "dir");
assert.equal(parsedRecycleItems[0].storage, "terma");
assert.equal(parsedRecycleItems[1].deleted_at, 100);
assert.equal(parsedRecycleItems[1].storage, "tunneldesk");

const restoreCommand = buildRestoreRemoteRecycleCommand(recycleId, recyclePath);
assert.match(restoreCommand, /\.terma-recycle-bin/);
assert.match(restoreCommand, /原路径已有同名项目，无法恢复/);
assert.match(restoreCommand, /mkdir -p '\/srv\/data'/);
assert.match(restoreCommand, /mv "\$terma_item\/payload" '\/srv\/data\/o'\\''k 文件\.txt'/);
const legacyRestoreCommand = buildRestoreRemoteRecycleCommand(recycleId, recyclePath, null, "tunneldesk");
assert.match(legacyRestoreCommand, /\.tunneldesk-recycle-bin/);
const listRecycleCommand = buildListRemoteRecycleCommand();
assert.match(listRecycleCommand, /path\.b64/);
assert.match(listRecycleCommand, /\.terma-recycle-bin/);
assert.match(listRecycleCommand, /\.tunneldesk-recycle-bin/);
assert.match(listRecycleCommand, /'terma'/);
assert.match(listRecycleCommand, /'tunneldesk'/);
assert.match(buildDeleteRemoteRecycleCommand(recycleId), /\.terma-recycle-bin/);
assert.match(buildDeleteRemoteRecycleCommand(recycleId), /rm -rf "\$terma_item"/);
assert.match(buildDeleteRemoteRecycleCommand(recycleId, "tunneldesk"), /\.tunneldesk-recycle-bin/);
const clearRecycleCommand = buildClearRemoteRecycleCommand();
assert.match(clearRecycleCommand, /\.terma-recycle-bin/);
assert.match(clearRecycleCommand, /\.tunneldesk-recycle-bin/);
assert.equal((clearRecycleCommand.match(/rm -rf "\$terma_root\/items"/g) || []).length, 2);
assert.throws(() => buildRecycleRemotePathCommand("/", recycleId), /根目录或当前目录/);
assert.throws(() => buildRecycleRemotePathCommand("/home/user/.terma-recycle-bin/items", recycleId), /回收站目录/);
assert.throws(() => buildRecycleRemotePathCommand("/home/user/.tunneldesk-recycle-bin/items", recycleId), /回收站目录/);
assert.throws(() => buildDeleteRemoteRecycleCommand("../../outside"), /项目编号无效/);
assert.throws(() => buildDeleteRemoteRecycleCommand(recycleId, "unknown"), /回收站来源无效/);
assert.throws(() => parseRemoteRecycleItems(`${recycleId}\tnot-base64!\t1\tfile`), /元数据已损坏/);

const singleArchive = normalizeCompressionRequest(["/srv/file.txt"], "/srv", "file-copy");
assert.equal(singleArchive.name, "file-copy.tar.gz");
assert.equal(singleArchive.output, "/srv/file-copy.tar.gz");
assert.equal(singleArchive.filename_encoding, "utf8");
assert.match(singleArchive.command, /LC_ALL=C tar --format=posix --pax-option='hdrcharset=ISO-IR 10646 2000 UTF-8' -czf/);
assert.match(singleArchive.command, /'\.\/file\.txt'/);
assert.match(require("../dist/sftp-operation-commands").archiveTarCreateOptions("default"), /'hdrcharset=ISO-IR 10646 2000 UTF-8'/);
assert.equal(resolveArchiveFilenameEncoding({sftp_filename_encoding:"gbk"}, "default"), "gbk");
assert.throws(() => resolveArchiveFilenameEncoding({sftp_filename_encoding:"utf8"}, "gbk"), /必须与当前 SFTP 文件名编码一致/);
const multiArchive = normalizeCompressionRequest(["/srv/folder", "/srv/-danger"], "/srv", "bundle.tar.gz", null, "utf-8");
assert.equal(multiArchive.paths.length, 2);
assert.equal(multiArchive.filename_encoding, "utf8");
assert.match(multiArchive.command, /--format=posix --pax-option='hdrcharset=ISO-IR 10646 2000 UTF-8'/);
assert.match(multiArchive.command, /'\.\/-danger'/);
assert.equal(normalizeArchiveFilenameEncoding("euc-kr"), "euc_kr");
assert.equal(normalizeArchiveFilenameEncoding("ISO-8859-1"), "latin1");
assert.throws(() => normalizeArchiveFilenameEncoding("cp500"), /不支持的压缩包文件名编码/);
const zipExtract = buildRemoteExtractCommand(null, "/srv/archive.zip", "/srv/output", {encoding:"gb18030", overwrite:false});
assert.equal(zipExtract.target, "/srv/output");
assert.equal(zipExtract.encoding, "gb18030");
assert.equal(zipExtract.overwrite, false);
assert.match(zipExtract.command, /^mkdir -p -- '\/srv\/output' && cd '\/srv\/output' && unzip -n -O 'GB18030' '\/srv\/archive\.zip'$/);
const defaultZipExtract = buildRemoteExtractCommand(null, "/srv/archive.zip", "/srv/output");
assert.match(defaultZipExtract.command, /unzip -o '\/srv\/archive\.zip'$/);
assert.doesNotMatch(defaultZipExtract.command, / -O /);
const tarExtractWithoutOverwrite = buildRemoteExtractCommand(null, "/srv/archive.tar.gz", "/srv/output", {overwrite:false});
assert.match(tarExtractWithoutOverwrite.command, /GNU tar/);
assert.match(tarExtractWithoutOverwrite.command, /--skip-old-files -xzf '\/srv\/archive\.tar\.gz'/);
const defaultTarExtract = buildRemoteExtractCommand(null, "/srv/archive.tar", "/srv/output");
assert.match(defaultTarExtract.command, /tar -xf '\/srv\/archive\.tar'$/);
const tarWithoutOverwrite = buildRemoteExtractCommand(null, "/srv/archive.tar", "/srv/output", {overwrite:false});
assert.match(tarWithoutOverwrite.command, /--skip-old-files -xf '\/srv\/archive\.tar'/);
assert.throws(() => normalizeCompressionRequest(["/srv/a", "/tmp/b"], "/srv", "bundle"), /同一目录/);
assert.throws(() => normalizeCompressionRequest(["/srv/a"], "/srv", "nested/bundle"), /不能包含路径/);
assert.throws(() => normalizeCompressionRequest(["/srv/a.tar.gz"], "/srv", "a.tar.gz"), /不能覆盖/);

assert.deepEqual(JSON.parse(JSON.stringify(sftpFileOperations.permissionModeToChecks("755"))), {
  ownerRead:true, ownerWrite:true, ownerExecute:true,
  groupRead:true, groupWrite:false, groupExecute:true,
  publicRead:true, publicWrite:false, publicExecute:true
});
assert.equal(sftpFileOperations.permissionChecksToMode({ownerRead:true,ownerWrite:true,ownerExecute:false,groupRead:true,groupWrite:false,groupExecute:false,publicRead:false,publicWrite:false,publicExecute:false}), "640");
assert.equal(sftpFileOperations.normalizePermissionMode("888"), "");

async function runDirectoryCancellationChecks() {
  const wait = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  let readerStarts = 0;
  let readerAborted = false;
  const delayedReader = (_connectionId, _remotePath, readerSignal) => new Promise((resolve, reject) => {
    readerStarts += 1;
    let timer = null;
    const onAbort = () => {
      readerAborted = true;
      if (timer) clearTimeout(timer);
      readerSignal?.removeEventListener?.("abort", onAbort);
      reject(Object.assign(new Error("SFTP directory request aborted"), {name:"AbortError"}));
    };
    if (readerSignal?.aborted) return onAbort();
    timer = setTimeout(() => {
      readerSignal?.removeEventListener?.("abort", onAbort);
      resolve({path:"/shared", entries:[]});
    }, 40);
    readerSignal?.addEventListener?.("abort", onAbort, {once:true});
  });

  const firstWaiter = new AbortController();
  const secondWaiter = new AbortController();
  const sharedOne = __loadDirectorySnapshot(9901, "/shared", false, true, delayedReader, firstWaiter.signal);
  const sharedTwo = __loadDirectorySnapshot(9901, "/shared", false, true, delayedReader, secondWaiter.signal);
  firstWaiter.abort();
  await assert.rejects(sharedOne, /aborted/);
  await assert.doesNotReject(sharedTwo, "一个标签取消不能中止另一个仍在等待的目录读取");
  assert.equal(readerStarts, 1, "同目录并发读取必须只启动一次底层扫描");
  assert.equal(readerAborted, false, "仍有等待者时不能中止共享底层读取");

  const onlyWaiter = new AbortController();
  const onlyRequest = __loadDirectorySnapshot(9902, "/cancelled", false, true, delayedReader, onlyWaiter.signal);
  onlyWaiter.abort();
  const replacementRead = __loadDirectorySnapshot(9902, "/cancelled", false, true, delayedReader);
  await assert.rejects(onlyRequest, /aborted/);
  await assert.doesNotReject(replacementRead, "新的目录刷新不能复用已经取消但尚未释放的请求");
  assert.equal(readerAborted, true, "唯一等待者取消后必须中止底层目录读取");

  readerAborted = false;
  const invalidatedRead = __loadDirectorySnapshot(9903, "/mutation", false, true, delayedReader);
  await wait(5);
  invalidateRemoteDirectoryCache(9903);
  const freshRead = __loadDirectorySnapshot(9903, "/mutation", false, true, async () => ({
    path:"/mutation", entries:[{name:"remaining.txt", type:"file"}]
  }));
  const invalidatedResult = await invalidatedRead;
  assert.deepEqual(invalidatedResult.entries.map(entry => entry.name), ["remaining.txt"],
    "失效前的等待者必须取得新快照，防止下一页混用新旧目录");
  assert.equal(readerAborted, false, "缓存失效不能把成功的文件操作变成目录请求失败");
  await freshRead;
  assert.deepEqual(__cachedDirectorySnapshot(9903, "/mutation")?.entries.map(entry => entry.name), ["remaining.txt"],
    "失效前的目录读取不能覆盖删除后的新快照");
  invalidateRemoteDirectoryCache(9903);

  let releaseOldReader;
  const ignoredAbort = new AbortController();
  const staleReader = __loadDirectorySnapshot(9904, "/replaced", false, true, () => new Promise(resolve => {
    releaseOldReader = resolve;
  }), ignoredAbort.signal);
  await wait(0);
  ignoredAbort.abort();
  await assert.rejects(staleReader, /aborted/);
  const replacementResult = await __loadDirectorySnapshot(9904, "/replaced", false, true, async () => ({
    path:"/replaced", entries:[{name:"replacement.txt", type:"file"}]
  }));
  releaseOldReader({path:"/replaced", entries:[{name:"stale.txt", type:"file"}]});
  await wait(0);
  assert.equal(__cachedDirectorySnapshot(9904, "/replaced"), replacementResult,
    "忽略中止信号的旧读取完成后，不能覆盖替代请求的新缓存");
  invalidateRemoteDirectoryCache(9904);

  let finishFirstScan;
  let scans = 0;
  let directoryEntries = Array.from({length:202}, (_, index) => ({
    name:`f${String(index).padStart(3, "0")}`, type:"file", size:1, mtime:1
  }));
  const mutationReader = async () => {
    scans += 1;
    const result = {path:"/paged", entries:directoryEntries};
    if (scans === 1) await new Promise(resolve => { finishFirstScan = resolve; });
    return result;
  };
  const firstPageRead = __loadDirectorySnapshot(9905, "/paged", false, true, mutationReader);
  await wait(0);
  directoryEntries = directoryEntries.filter(entry => entry.name !== "f005");
  invalidateRemoteDirectoryCache(9905);
  finishFirstScan();
  const firstSnapshot = await firstPageRead;
  const secondSnapshot = await __loadDirectorySnapshot(9905, "/paged", false, false, mutationReader);
  const firstPage = paginateRemoteEntries(firstSnapshot.entries, {page:1, page_size:200});
  const secondPage = paginateRemoteEntries(secondSnapshot.entries, {page:2, page_size:200});
  const names = [...firstPage.entries, ...secondPage.entries].map(entry => entry.name);
  assert.equal(scans, 2, "没有其他刷新者时，失效读取必须重新扫描目录");
  assert.equal(names.length, 201);
  assert.ok(names.includes("f200"), "删除发生在首页读取期间，后续分页不能遗漏仍存在的文件");
  assert.ok(!names.includes("f005"), "重试结果不能继续返回已删除的文件");
  assert.equal(firstSnapshot, secondSnapshot);
  invalidateRemoteDirectoryCache(9905);

  let changingReads = 0;
  const changingDirectory = __loadDirectorySnapshot(9906, "/changing", false, true, async () => {
    changingReads += 1;
    await wait(0);
    invalidateRemoteDirectoryCache(9906);
    return {path:"/changing", entries:[]};
  });
  await assert.rejects(changingDirectory, error => {
    assert.equal(error.code, "SFTP_DIRECTORY_CHANGED");
    assert.equal(error.publicCode, "sftp_directory_changed");
    assert.equal(error.statusCode, 409);
    return true;
  });
  assert.equal(changingReads, 3, "持续写入时最多进行初次读取和两次重试");
  assert.equal(__cachedDirectorySnapshot(9906, "/changing"), null);
  invalidateRemoteDirectoryCache(9906);

  let finishShell;
  let failNative;
  let shellReads = 0;
  const shellReader = async () => {
    shellReads += 1;
    if (shellReads === 1) await new Promise(resolve => { finishShell = resolve; });
    return {path:"/fallback", entries:[{name:"shell.txt", type:"file"}]};
  };
  const shellRead = __loadDirectorySnapshot(9907, "/fallback", false, true, shellReader);
  await wait(0);
  invalidateRemoteDirectoryCache(9907);
  const nativeRead = __loadDirectorySnapshot(9907, "/fallback", false, true,
    () => new Promise((_resolve, reject) => { failNative = reject; }));
  const nativeRejected = assert.rejects(nativeRead, /Failure/);
  await wait(0);
  finishShell();
  const shellResult = await shellRead;
  assert.deepEqual(shellResult.entries.map(entry => entry.name), ["shell.txt"],
    "兼容读取重试不能加入尚未完成的原生读取");
  assert.equal(shellReads, 2);
  failNative(new Error("Failure"));
  await nativeRejected;
  invalidateRemoteDirectoryCache(9907);
}

runDirectoryCancellationChecks()
  .then(() => {
    require("node:child_process").execFileSync(process.execPath, [path.join(__dirname, "sftp-directory-latency-check.js")], {stdio:"inherit"});
    console.log("SFTP pagination checks passed");
  })
  .catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
