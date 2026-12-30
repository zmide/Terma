"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {loadFrontendService} = require("./frontend-service-test-helper");
const {registerAuxiliaryTerminalSession,releaseAuxiliaryTerminalSession,auxiliaryTerminalOwner,terminalSessionHasWorkspaceOwner} =
  loadFrontendService("frontend/src/features/terminal/terminal-session-state.ts");
const {freshPanelLayout, cleanPanelLayout, cleanPanelPreferences, createPanelModel, panelLayout, panelKinds, panelKindsForContext, projectPanelLayout} =
  loadFrontendService("frontend/src/features/terminal-panel/panel-model.ts", {window:{}});
const plain = value => JSON.parse(JSON.stringify(value));

const original = freshPanelLayout(["commands", "files"]);
original.password = "must-not-persist";
original.tabs[0].command = "must-not-run";
original.tabs[0].binding = {mode:"connection", connectionId:7, token:"must-not-persist"};
original.height = Infinity;
original.width = -1;
const cleaned = cleanPanelLayout(original);
assert.equal(cleaned.height, 220);
assert.equal(cleaned.width, 260);
assert.equal(cleaned.tabs[0].binding, undefined, "legacy binding is removed; all tools follow main terminal");
assert.doesNotMatch(JSON.stringify(cleaned), /must-not|password|command"|token/);
const duplicated = freshPanelLayout(["commands", "files"]);
duplicated.tabs.push({...duplicated.tabs[0]});
duplicated.tabs.push({key:"panel-tab-duplicate-files",kind:"files"});
duplicated.layout.tabs.push("missing", duplicated.tabs[0].key, "panel-tab-duplicate-files");
duplicated.rightLayout={type:"pane",id:duplicated.layout.id,tabs:[duplicated.tabs[0].key],activeTabKey:duplicated.tabs[0].key};
const restored = cleanPanelLayout(duplicated);
assert.equal(restored.tabs.length, panelKinds.length);
assert.equal(new Set(panelLayout.leaves(restored.layout).flatMap(pane => pane.tabs)).size, panelKinds.length);
assert.equal(restored.rightLayout, null);

const cycle = {type:"split", id:"cycle", direction:"row", ratio:0.5};
cycle.first = cycle; cycle.second = original.layout;
assert.doesNotThrow(() => cleanPanelLayout({...original, layout:cycle}));
assert.deepEqual(plain(cleanPanelLayout({version:99})), plain(freshPanelLayout()));
const migrated = cleanPanelPreferences(null, {visible:"1", height:"76"});
assert.equal(migrated.visible, true);
assert.equal(migrated.current.height, 140);
let changes = 0;
const model = createPanelModel(migrated, () => changes++);
const added = model.add("files", "column");
assert.ok(added.startsWith("panel-tab-"));
assert.equal(panelLayout.leaves(model.current().layout).length, 2);
model.state.presetDraft = "Review layout";
const id = model.savePreset();
assert.ok(id);
model.state.preferences.defaultId = id;
model.current().height = 300;
assert.notEqual(model.state.preferences.presets[0].value.height, 300, "saved layouts must be snapshots");
model.state.presetDraft = "Renamed layout";
model.renamePreset(id);
assert.equal(model.state.preferences.presets[0].name, "Renamed layout");
model.restore(model.state.preferences.presets[0].value);
assert.equal(model.current().height, 140);
assert.equal(model.current().tabs[1].binding, undefined);
const first = model.current().tabs[0].key, firstPane = panelLayout.findPaneForTab(first,model.current().layout);
assert.equal(model.move(added,{paneId:firstPane.id,zone:"center"}),true);
assert.equal(panelLayout.leaves(model.current().layout).length,1);
assert.equal(model.move(added,{paneId:firstPane.id,zone:"bottom"}),true);
assert.equal(panelLayout.leaves(model.current().layout).length,2);
assert.equal(new Set(panelLayout.leaves(model.current().layout).flatMap(p=>p.tabs)).size,panelKinds.length);
assert.equal(cleanPanelLayout({...model.current(),height:0}).height,28);
assert.equal(model.dock(added, "right"), true);
assert.equal(model.findPaneForTab(added).id, model.current().rightLayout.id);
assert.equal(model.current().layout.tabs.includes(added), false);
model.toggleSection(model.current().rightLayout.id, added);
assert.ok(model.state.collapsedRight.has(added));
model.activate(model.current().rightLayout.id, added);
assert.equal(model.state.collapsedRight.has(added), false);
model.toggleSection(model.current().rightLayout.id, added);
model.toggleSection(model.current().rightLayout.id, added);
assert.equal(model.state.collapsedRight.has(added), false);
assert.equal(model.close(added), true);
assert.equal(model.current().rightLayout, null);
assert.ok(model.findPaneForTab(added).tabs.includes(added));
assert.equal(model.current().tabs.length, panelKinds.length);
assert.equal(model.close(model.current().tabs[0].key), false);
for (let index = 0; index < 20; index++) model.add("commands");
assert.equal(model.current().tabs.length, panelKinds.length);
const keys = model.current().tabs.map(tab=>tab.key);
model.restore(freshPanelLayout(["terminal"]));
assert.deepEqual([...model.current().tabs.map(tab=>tab.key)].sort(), [...keys].sort(), "presets preserve controller identities");
model.dock(added,"right");
const bottom = model.current().layout.id;
assert.equal(model.move(added,{paneId:bottom,zone:"left"}),true);
assert.equal(model.current().rightLayout,null);
assert.equal(panelLayout.leaves(model.current().layout).length,2);
for (const tab of model.current().tabs) model.dock(tab.key,"right");
assert.equal(model.current().layout,null);
model.state.maximized=true;model.state.maximizedRegion="right";
model.returnRight();
assert.equal(model.current().rightLayout,null);
assert.equal(model.state.maximized,false);
assert.equal(new Set(model.leaves().flatMap(p=>p.tabs)).size,panelKinds.length);
const legacy = {version:1,position:"right",tabs:[{key:"panel-tab-old",kind:"terminal"}],
  layout:{type:"pane",id:"old",tabs:["panel-tab-old"],activeTabKey:"panel-tab-old"}};
const upgraded = cleanPanelLayout(legacy);
assert.equal(upgraded.rightLayout.activeTabKey,"panel-tab-old");
assert.equal(upgraded.tabs.length,panelKinds.length);
assert.equal(panelLayout.leaves(upgraded.layout)[0].tabs.length,panelKinds.length-1);
assert.deepEqual(plain(panelKindsForContext('terminal')),['commands','files','terminal','performance']);
assert.deepEqual(plain(panelKindsForContext('quick-terminal')),plain(panelKindsForContext('terminal')));
assert.deepEqual(plain(panelKindsForContext('sftp')),['remote-terminal','terminal','performance']);
for (const kind of ['settings','local-files','forward-list','logs',undefined])
  assert.deepEqual(plain(panelKindsForContext(kind)),['terminal']);
assert.equal(registerAuxiliaryTerminalSession('panel-remote-sftp-1','sftp-1'),true);
assert.equal(auxiliaryTerminalOwner('panel-remote-sftp-1'),'sftp-1');
assert.equal(registerAuxiliaryTerminalSession('sftp-1','sftp-1'),false,'an auxiliary session cannot shadow its workspace owner');
assert.equal(terminalSessionHasWorkspaceOwner('panel-remote-sftp-1',key=>key==='sftp-1'),true);
assert.equal(terminalSessionHasWorkspaceOwner('panel-remote-sftp-1',key=>key==='other'),false,'orphaned panel sessions cannot keep a transport alive');
assert.equal(terminalSessionHasWorkspaceOwner('terminal-1',key=>key==='terminal-1'),true,'ordinary terminal ownership remains unchanged');
releaseAuxiliaryTerminalSession('panel-remote-sftp-1');
assert.equal(auxiliaryTerminalOwner('panel-remote-sftp-1'),'','released panel sessions have no transport owner');
const sftpEntry=fs.readFileSync(path.join(__dirname,'../frontend/src/entries/about-embed.ts'),'utf8');
assert.match(sftpEntry,/sftpView\.refresh\(key, 'banner'\);\s*}\s*window\.dispatchEvent\(new CustomEvent\('terma:workspace-target-changed'\)\);/,
  'SFTP connection state changes refresh the contextual panel target');
const projectionModel=createPanelModel(cleanPanelPreferences(null),()=>{});
const local=projectionModel.current().tabs.find(tab=>tab.kind==='terminal').key;
projectionModel.add('files','row');
const beforeProjection=JSON.stringify(projectionModel.current());
const projected=projectPanelLayout(projectionModel.current().layout,projectionModel.current().tabs,panelKindsForContext('settings'));
assert.equal(projected.type,'pane','empty context branches are pruned');
assert.deepEqual(plain(projected.tabs),[local]);
assert.equal(projected.activeTabKey,local,'hidden selected tool falls back to the local terminal');
assert.equal(JSON.stringify(projectionModel.current()),beforeProjection,'context projection must not mutate saved layout');
projectionModel.dock(projectionModel.current().tabs.find(tab=>tab.kind==='files').key,'right');
assert.equal(projectPanelLayout(projectionModel.current().rightLayout,projectionModel.current().tabs,panelKindsForContext('sftp')),null);
assert.ok(projectPanelLayout(projectionModel.current().rightLayout,projectionModel.current().tabs,panelKindsForContext('terminal')));
model.deletePreset(id);
assert.equal(model.state.preferences.defaultId, "");
assert.ok(changes > 10);
const {createLocalTerminalGroups} = loadFrontendService("frontend/src/features/terminal-panel/panel-terminal-model.ts");
const groups = createLocalTerminalGroups();
groups.add("one"); groups.add("two"); groups.add("three", "row");
assert.equal(groups.groups.length, 2);
assert.deepEqual(plain(groups.keys(groups.current().layout)), ["two","three"]);
groups.select("one"); groups.add("four","column");
assert.equal(groups.current().layout.direction,"column");
groups.select("missing"); assert.equal(groups.focused,"four");
groups.remove("four"); assert.equal(groups.focused,"one");
assert.equal(groups.current().layout.type,"pane");
groups.remove("one"); assert.equal(groups.focused,"two");
groups.remove("two"); assert.equal(groups.focused,"three");
groups.remove("three"); assert.equal(groups.current(),undefined); assert.equal(groups.focused,"");
const {createFileListWindow} = loadFrontendService("frontend/src/features/files/file-list-window.ts");
const window = createFileListWindow();
const fill = page => Array.from({length:50},(_,i)=>({index:(page-1)*50+i}));
window.sync("host/path",1,50,50000,fill(1));
assert.equal(window.range(0,400,36).missingPage,0);
assert.ok(window.range(0,400,36).items.length<40);
assert.equal(window.range(25000*36,400,36).missingPage,500,"overscan requests the preceding page");
for(let page=495;page<=510;page++){window.sync("host/path",page,50,50000,fill(page));window.range(25000*36,400,36);}
assert.ok(window.pageCount()<=5,"cache stays bounded when jumping through a large directory");
window.sync("host/path",1000,50,50000,fill(1000));
assert.equal(window.hasPage(1000),true,"active page is tracked in cache");
assert.equal(window.hasPage(1),false,"evicted page is not reported as cached");
const end = window.range(50000*36,400,36);
assert.equal(end.items.at(-1).value.index,49999);assert.equal(end.bottom,0);
window.sync("host/path",1,50,50,fill(1));
assert.equal(window.hasPage(1),true,"current page remains after shrinking total");
assert.equal(window.hasPage(1000),false,"pages beyond new total are pruned");
window.sync("host/path",1,50,0,[]);
assert.equal(window.pageCount(),0,"empty directory clears cached pages");
window.sync("other-host/path",1,50,1,[{index:0}]);
assert.equal(window.loaded().length,1,"changing ownership clears every cached page");
async function checkLocalTerminalCloseDeduplication() {
  const closed = [];
  let listener = null;
  const fakeElement = () => ({ className: "", dataset: {}, checkVisibility: () => false, remove() {} });
  const fakeTerm = { cols: 80, rows: 24, options: {}, loadAddon() {}, open() {}, write() {}, focus() {}, dispose() {}, onData() {}, onResize() {} };
  const { createLocalTerminalSession } = loadFrontendService("frontend/src/features/terminal-panel/panel-terminal-session.ts", {
    crypto: require("node:crypto"),
    document: { createElement: fakeElement },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => fn(),
    require: name => {
      if (name === "../terminal/terminal-libraries") {
        return { terminalLibraries: { ensure: async () => {}, terminal: () => fakeTerm, fit: () => ({ fit() {} }) } };
      }
      if (name === "../terminal/installed-services") return { terminalServices: {} };
      throw new Error(`Unexpected dep: ${name}`);
    }
  });
  const bridge = {
    onLocalTerminal(cb) { listener = cb; return () => { listener = null; }; },
    startLocalTerminal: async () => ({ ok: true }),
    writeLocalTerminal: async () => ({ ok: true }),
    resizeLocalTerminal: async () => ({ ok: true }),
    closeLocalTerminal: async id => { closed.push(id); }
  };
  const running = createLocalTerminalSession(bridge, { id: "pwsh", label: "PS" }, false, () => {});
  await running.start();
  await running.dispose();
  assert.equal(closed.length, 1, "active local terminal closes once on dispose");

  const exited = createLocalTerminalSession(bridge, { id: "pwsh", label: "PS" }, false, () => {});
  await exited.start();
  listener({ id: exited.state.key, type: "exit" });
  await exited.dispose();
  assert.equal(closed.length, 1, "exited local terminal does not send a redundant close IPC");
}
checkLocalTerminalCloseDeduplication().then(
  () => console.log("Utility panel checks passed: contextual tools, nonmutating layout projection, dual docks, migration, stable identities and secret whitelist."),
  error => { console.error(error); process.exitCode = 1; }
);
