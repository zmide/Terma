import {otherConnectionsEnabled} from '@/shared/browser-ui';
import { isRemoteProtocol, type RemoteProfile, type RemoteProtocol } from './profile-model';
import type { ConnectionCreateDraft } from '../connections/connection-create-switcher';
import type { ListProfile } from './profile-list-service';
import type { ProfileEditorPort, RemoteServicePort } from './profile-service';

interface EditorTab { key: string; pinned?: boolean; protocol?: string; title?: string; subtitle?: string }
export interface RemoteEditorBinding {
  ownerKey?: string;
  defaultGroup: string;
  onCreateGroup(apply: (name: string) => boolean): void;
  onTest(id: number, button: HTMLButtonElement | null): Promise<unknown>;
  onClose(): void;
  onProtocolChange?(protocol: RemoteProtocol): void;
  onSwitchToSsh?(draft: ConnectionCreateDraft): void;
  servicePort: ProfileEditorPort;
}

export interface RemoteCreateOptions {
  replaceTabKey?: string;
  draft?: Partial<ConnectionCreateDraft>;
}

export interface RemoteProfileEditorHost extends RemoteServicePort {
  defaultGroup: string;
  pendingGroup(): string;
  profile(id: number): ListProfile | undefined;
  endpoint(profile: RemoteProfile): string;
  protocolLabel(protocol: RemoteProtocol): string;
  select(profile: ListProfile | null, updateTab: boolean): void;
  workspace(tab: {title: string; subtitle: string; key: string; id: number; protocol: RemoteProtocol}, updateTab: boolean): void;
  replaceTab(fromKey: string, tab: {title: string; subtitle: string; key: string; id: number; protocol: RemoteProtocol}): void;
  switchToSsh(draft: ConnectionCreateDraft, fromTabKey: string): void;
  activeTab(): EditorTab | undefined;
  owns(tab: EditorTab): boolean;
  close(key: string): void;
  groupDialog(apply: (name: string) => void): void;
  rememberGroup(name: string): void;
  closeVnc(id: number): Promise<unknown>;
  reload(): Promise<void>;
  paintList(): void;
  render(profile: RemoteProfile, binding: RemoteEditorBinding): void;
  open(profile: ListProfile, options: {forceLaunch: boolean}): unknown;
  localize(message: string): string;
}

export function createRemoteProfileEditor(host: RemoteProfileEditorHost, test: RemoteEditorBinding['onTest']) {
  const tr = host.tr;
  function render(profile: RemoteProfile) {
    let tab = host.activeTab();
    const owned = () => !tab || host.owns(tab);
    const resolveTab = () => {
      if (tab && host.owns(tab)) return tab;
      const current = host.activeTab();
      if (current && current.key.startsWith('remote-new-') && !profile.id) tab = current;
      return tab && host.owns(tab) ? tab : undefined;
    };
    host.render(profile, {
      ownerKey: tab?.key, defaultGroup: host.defaultGroup,
      onCreateGroup: apply => host.groupDialog(name => {
        if ((!tab || resolveTab()) && apply(name)) host.rememberGroup(name);
      }),
      onTest: test,
      onClose: () => { const currentTab = resolveTab(); if (currentTab) host.close(currentTab.key); },
      onProtocolChange: next => {
        const currentTab = resolveTab();
        if (profile.id || !currentTab) return;
        const canRenameKey = currentTab.key === 'edit' || currentTab.key.startsWith('remote-new-');
        const nextKey = canRenameKey ? `remote-new-${next}` : currentTab.key;
        const title = tr('remote:auto.add_protocol_short', { protocol: host.protocolLabel(next) });
        const subtitle = currentTab.subtitle || tr('remote:auto.new_remote_connection');
        host.replaceTab(currentTab.key, { title, subtitle, key: nextKey, id: 0, protocol: next });
        const updated = host.activeTab();
        if (updated && updated.key === nextKey) tab = updated;
      },
      onSwitchToSsh: draft => {
        const currentTab = resolveTab();
        if (profile.id || !otherConnectionsEnabled() || !currentTab) return;
        host.switchToSsh(draft, currentTab.key);
      },
      servicePort: {
        api: host.api, tr, notify: host.notify, unlocked: host.unlocked, defaultGroup: host.defaultGroup, localize: host.localize,
        refreshSaved: async (id, group, invalidateVnc) => {
          if (invalidateVnc) await host.closeVnc(id);
          host.rememberGroup(group);
          await host.reload();
          host.paintList();
        },
        complete: (id, action) => {
          const currentTab = resolveTab();
          if (!currentTab || (action !== 'close' && action !== 'open')) return;
          currentTab.pinned = false;
          host.close(currentTab.key);
          if (action === 'open') {
            const saved = host.profile(id);
            if (saved) host.open(saved, {forceLaunch: true});
          }
        }
      }
    });
  }

  function create(protocol = 'rdp', groupName = '', updateTab = true, options: RemoteCreateOptions = {}) {
    if (!otherConnectionsEnabled()) return;
    if (!host.unlocked(tr('remote:auto.add_connection'))) return;
    const kind = isRemoteProtocol(protocol) ? protocol : 'rdp';
    const resolvedGroup = groupName || options.draft?.group_name || host.pendingGroup() || host.defaultGroup;
    const title = tr('remote:auto.add_protocol_short', {protocol: host.protocolLabel(kind)});
    const rawGroup = groupName && groupName !== '__new_group__' ? groupName : '';
    const displayGroup = rawGroup === host.defaultGroup
      ? tr('connections:auto.default_group', {defaultValue: '默认分组'})
      : rawGroup;
    const subtitle = displayGroup ? tr('remote:auto.group_named', {name: displayGroup}) : tr('remote:auto.new_remote_connection');
    host.select(null, updateTab);
    if (updateTab && options.replaceTabKey) {
      host.replaceTab(options.replaceTabKey, {title, subtitle, key: `remote-new-${kind}`, id: 0, protocol: kind});
    } else {
      host.workspace({title, subtitle, key: `remote-new-${kind}`, id: 0, protocol: kind}, updateTab);
    }
    const draft = options.draft;
    render({
      protocol: kind,
      name: draft?.name || '',
      group_name: resolvedGroup,
      host: draft?.host || '',
      username: draft?.username || '',
      tags: draft?.tags || '',
      options: {}
    });
  }

  function edit(id: number, updateTab = true) {
    if (!otherConnectionsEnabled()) return;
    if (!host.unlocked(tr('remote:actions.edit'))) return;
    const profile = host.profile(id);
    if (!profile) return;
    host.select(profile, updateTab);
    host.workspace({title: tr('remote:auto.edit_named', {name: profile.name}), subtitle: host.endpoint(profile),
      key: `remote-edit-${id}`, id, protocol: profile.protocol}, updateTab);
    render(profile);
    if (updateTab) host.paintList();
  }
  return {create, edit, render};
}
