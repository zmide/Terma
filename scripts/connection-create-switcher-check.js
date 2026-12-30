const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript-legacy');

const root = path.resolve(__dirname, '..');

function loadTsModule(relative, deps = {}) {
  const filename = path.join(root, relative);
  const source = fs.readFileSync(filename, 'utf8');
  const transpiled = ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
  }).outputText;
  const mod = { exports: {} };
  const context = vm.createContext({
    module: mod,
    exports: mod.exports,
    require(specifier) {
      if (Object.prototype.hasOwnProperty.call(deps, specifier)) return deps[specifier];
      if (specifier === '@/shared/connection-group') return { DEFAULT_CONNECTION_GROUP: '默认分组' };
      if (specifier === '../remote/profile-model') {
        const remoteProtocols = ['rdp', 'vnc', 'xdmcp', 'ftp', 'telnet', 'serial'];
        return {
          remoteProtocols,
          isRemoteProtocol: value => remoteProtocols.includes(value),
        };
      }
      throw new Error(`Unexpected import in test: ${specifier}`);
    },
  });
  new vm.Script(transpiled, { filename }).runInContext(context);
  return mod.exports;
}

function makeFakeForm(values = {}) {
  const fields = new Map();
  for (const [id, value] of Object.entries(values)) {
    fields.set(`#${id}`, { value: String(value), checked: value === true });
  }
  let noticeRemoved = false;
  return {
    dataset: { remoteProfileLinkId: '91' },
    querySelector(selector) {
      if (selector === '.remote-management-link-notice') {
        return { remove() { noticeRemoved = true; } };
      }
      return fields.get(selector) || null;
    },
    get valueOf() {
      return id => fields.get(`#${id}`)?.value;
    },
    get noticeRemoved() {
      return noticeRemoved;
    },
  };
}

let android = false;
const switcher = loadTsModule('frontend/src/features/connections/connection-create-switcher.ts', {
  '@/shared/browser-ui': { otherConnectionsEnabled: () => !android },
});

// 1. 分组规范化
assert.equal(switcher.normalizeCreateGroup('__new_group__', '默认分组'), '默认分组');
assert.equal(switcher.normalizeCreateGroup('  ', '默认分组'), '默认分组');
assert.equal(switcher.normalizeCreateGroup('生产环境', '默认分组'), '生产环境');

// 2. SSH -> 其他协议草稿捕获：保留公共字段，主动清零密码/口令/关联
const sshForm = makeFakeForm({
  conn_name: 'App Server',
  conn_group: '生产环境',
  conn_host: 'app.example.test',
  conn_user: 'deploy',
  conn_tags: 'web,prod',
  conn_password: 'ssh-secret-password',
  conn_key_passphrase: 'key-secret-passphrase',
  conn_clear_key_passphrase: true,
});
const sshDraft = switcher.captureSshCreateDraft(sshForm, '默认分组');
assert.deepEqual({ ...sshDraft }, {
  name: 'App Server',
  group_name: '生产环境',
  host: 'app.example.test',
  username: 'deploy',
  tags: 'web,prod',
});
assert.equal(sshForm.valueOf('conn_password'), '');
assert.equal(sshForm.valueOf('conn_key_passphrase'), '');
assert.equal(sshForm.querySelector('#conn_clear_key_passphrase').checked, false);
assert.equal(sshForm.dataset.remoteProfileLinkId, undefined);
assert.equal(sshForm.noticeRemoved, true);

// 3. 其他协议 -> SSH 草稿捕获：FTP 默认 anonymous 不带入 SSH，密码清零
const remoteForm = makeFakeForm({ remote_password: 'ftp-secret-password' });
const remoteDraftState = {
  remote_name: 'Storage FTP',
  remote_group: '__new_group__',
  remote_host: 'ftp.example.test',
  remote_username: 'anonymous',
  remote_tags: 'files',
  remote_password: 'ftp-secret-password',
  remote_clear_password: true,
};
const capturedFromFtp = switcher.captureRemoteCreateDraft(remoteDraftState, 'ftp', '默认分组', remoteForm);
assert.deepEqual({ ...capturedFromFtp }, {
  name: 'Storage FTP',
  group_name: '默认分组',
  host: 'ftp.example.test',
  username: '',
  tags: 'files',
});
assert.equal(remoteDraftState.remote_password, '');
assert.equal(remoteDraftState.remote_clear_password, false);
assert.equal(remoteForm.valueOf('remote_password'), '');

// 4. applySshCreateDraft 不泄露密码、移除旧关联
const targetSshForm = makeFakeForm({
  conn_name: '',
  conn_host: '',
  conn_user: '',
  conn_tags: '',
  conn_password: 'stale-password',
  conn_key_passphrase: 'stale-passphrase',
});
switcher.applySshCreateDraft(targetSshForm, {
  name: 'Migrated',
  host: 'migrated.example.test',
  username: 'admin',
  tags: 'ops',
});
assert.equal(targetSshForm.valueOf('conn_name'), 'Migrated');
assert.equal(targetSshForm.valueOf('conn_host'), 'migrated.example.test');
assert.equal(targetSshForm.valueOf('conn_user'), 'admin');
assert.equal(targetSshForm.valueOf('conn_tags'), 'ops');
assert.equal(targetSshForm.valueOf('conn_password'), '');
assert.equal(targetSshForm.valueOf('conn_key_passphrase'), '');
assert.equal(targetSshForm.dataset.remoteProfileLinkId, undefined);

// 5. 平台边界校验：桌面/Web 支持全部 7 类，拒绝未知；Android 拒绝全部非 SSH
for (const type of ['ssh', 'rdp', 'vnc', 'xdmcp', 'ftp', 'telnet', 'serial']) {
  assert.equal(switcher.canSwitchCreateType(type), true, `desktop should allow ${type}`);
}
assert.equal(switcher.canSwitchCreateType('unknown'), false);
assert.equal(switcher.canSwitchCreateType(''), false);

let calledRemote = 0;
let calledSsh = 0;
const switchPort = {
  isUnlocked: () => true,
  isBusy: () => false,
  toRemote: () => { calledRemote += 1; },
  toSsh: () => { calledSsh += 1; },
};
assert.equal(switcher.switchConnectionCreateType('rdp', sshDraft, switchPort), true);
assert.equal(calledRemote, 1);

android = true;
assert.equal(switcher.canSwitchCreateType('ssh'), true);
for (const protocol of ['rdp', 'vnc', 'xdmcp', 'ftp', 'telnet', 'serial']) {
  assert.equal(switcher.canSwitchCreateType(protocol), false, `android must hide/reject ${protocol}`);
  assert.equal(switcher.switchConnectionCreateType(protocol, sshDraft, switchPort), false);
}
assert.equal(calledRemote, 1);
assert.equal(switcher.switchConnectionCreateType('ssh', capturedFromFtp, switchPort), true);
assert.equal(calledSsh, 1);

// 6. 锁定或忙碌时拒绝切换，且懒捕获回调不得提前执行或清空凭据
android = false;
let lazyCaptured = false;
const guardedForm = makeFakeForm({ conn_name: 'Pending', conn_password: 'keep-me-secret' });
const guardedDraft = () => {
  lazyCaptured = true;
  return switcher.captureSshCreateDraft(guardedForm, '默认分组');
};
assert.equal(switcher.switchConnectionCreateType('vnc', guardedDraft, { ...switchPort, isUnlocked: () => false }), false);
assert.equal(switcher.switchConnectionCreateType('vnc', guardedDraft, { ...switchPort, isBusy: () => true }), false);
assert.equal(lazyCaptured, false, 'guarded switch must not evaluate lazy capture');
assert.equal(guardedForm.valueOf('conn_password'), 'keep-me-secret', 'guarded switch must not clear credentials');
assert.equal(calledRemote, 1);

// 6b. 显式输入的 anonymous 用户名在 clearFtpDefaultUsername=false 时保留
const explicitAnonDraft = {
  remote_name: 'Anon SSH',
  remote_group: '默认分组',
  remote_host: 'anon.example.test',
  remote_username: 'anonymous',
  remote_tags: '',
  remote_password: 'secret',
  remote_clear_password: false,
};
const preservedAnon = switcher.captureRemoteCreateDraft(explicitAnonDraft, 'ftp', '默认分组', null, { clearFtpDefaultUsername: false });
assert.equal(preservedAnon.username, 'anonymous', 'explicit anonymous username must survive switching back');
assert.equal(explicitAnonDraft.remote_password, '');

// 7. Tile UI 组件与无下拉框约束
for (const file of [
  'frontend/src/components/ui/toggle-group/toggle-group.tsx',
  'frontend/src/components/ui/toggle-group/toggle-group.module.scss',
  'frontend/src/components/ui/toggle-group/index.ts',
  'frontend/src/features/connections/ConnectionTypeSwitcher.tsx',
]) {
  assert.equal(fs.existsSync(path.join(root, file)), true, `missing ${file}`);
}
const remoteFormSource = fs.readFileSync(path.join(root, 'frontend/src/features/connections/RemoteProfileForm.tsx'), 'utf8');
assert.equal(remoteFormSource.includes("select('remote_protocol'"), false, 'RemoteProfileForm must not render a protocol dropdown');
assert.equal(remoteFormSource.includes('ConnectionTypeSwitcher'), true, 'RemoteProfileForm must render ConnectionTypeSwitcher');

console.log('Connection create switcher check passed.');
