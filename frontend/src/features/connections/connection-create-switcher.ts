import { otherConnectionsEnabled } from '@/shared/browser-ui';
import { DEFAULT_CONNECTION_GROUP } from '@/shared/connection-group';
import { isRemoteProtocol, type ProfileDraft, type RemoteProtocol } from '../remote/profile-model';
import type { ConnectionCreateType } from './ConnectionTypeSwitcher';

export interface ConnectionCreateDraft {
  name: string;
  group_name: string;
  host: string;
  username: string;
  tags: string;
}

export function normalizeCreateGroup(group: unknown, fallback = DEFAULT_CONNECTION_GROUP): string {
  const value = String(group ?? '').trim();
  if (!value || value === '__new_group__') return String(fallback || DEFAULT_CONNECTION_GROUP);
  return value;
}

export function canSwitchCreateType(target: unknown): target is ConnectionCreateType {
  if (target === 'ssh') return true;
  return otherConnectionsEnabled() && isRemoteProtocol(target);
}

function readInputValue(form: ParentNode | null | undefined, id: string): string {
  const element = form?.querySelector?.(`#${id}`) as HTMLInputElement | HTMLSelectElement | null;
  return String(element?.value ?? '');
}

function clearInputValue(form: ParentNode | null | undefined, id: string) {
  const element = form?.querySelector?.(`#${id}`) as HTMLInputElement | null;
  if (element) element.value = '';
}

export function captureSshCreateDraft(
  form: HTMLFormElement,
  fallbackGroup = DEFAULT_CONNECTION_GROUP
): ConnectionCreateDraft {
  const draft: ConnectionCreateDraft = {
    name: readInputValue(form, 'conn_name'),
    group_name: normalizeCreateGroup(readInputValue(form, 'conn_group'), fallbackGroup),
    host: readInputValue(form, 'conn_host'),
    username: readInputValue(form, 'conn_user'),
    tags: readInputValue(form, 'conn_tags'),
  };
  // 切换协议时主动清空秘密字段与关联状态，绝不跨协议携带密码或口令。
  clearInputValue(form, 'conn_password');
  clearInputValue(form, 'conn_key_passphrase');
  const clearPassphrase = form.querySelector?.('#conn_clear_key_passphrase') as HTMLInputElement | null;
  if (clearPassphrase) clearPassphrase.checked = false;
  if (form.dataset) delete form.dataset.remoteProfileLinkId;
  form.querySelector?.('.remote-management-link-notice')?.remove?.();
  return draft;
}

export function applySshCreateDraft(
  form: HTMLFormElement,
  draft: Partial<ConnectionCreateDraft>
): void {
  const pairs: Array<[string, string | undefined]> = [
    ['conn_name', draft.name],
    ['conn_host', draft.host],
    ['conn_user', draft.username],
    ['conn_tags', draft.tags],
  ];
  for (const [id, value] of pairs) {
    if (value === undefined) continue;
    const input = form.querySelector?.(`#${id}`) as HTMLInputElement | null;
    if (input) input.value = String(value);
  }
  clearInputValue(form, 'conn_password');
  clearInputValue(form, 'conn_key_passphrase');
  if (form.dataset) delete form.dataset.remoteProfileLinkId;
  form.querySelector?.('.remote-management-link-notice')?.remove?.();
}

export function captureRemoteCreateDraft(
  draft: ProfileDraft,
  currentProtocol: string,
  fallbackGroup = DEFAULT_CONNECTION_GROUP,
  form?: HTMLFormElement | null,
  options?: { clearFtpDefaultUsername?: boolean }
): ConnectionCreateDraft {
  const rawUsername = String(draft.remote_username ?? '');
  const shouldClearFtpDefault = options?.clearFtpDefaultUsername ?? true;
  const username = shouldClearFtpDefault && currentProtocol === 'ftp' && rawUsername === 'anonymous' ? '' : rawUsername;
  const captured: ConnectionCreateDraft = {
    name: String(draft.remote_name ?? ''),
    group_name: normalizeCreateGroup(draft.remote_group, fallbackGroup),
    host: String(draft.remote_host ?? ''),
    username,
    tags: String(draft.remote_tags ?? ''),
  };
  draft.remote_password = '';
  draft.remote_clear_password = false;
  clearInputValue(form, 'remote_password');
  return captured;
}

export interface SwitchConnectionCreateTypePort {
  isUnlocked(): boolean;
  isBusy(): boolean;
  toRemote(protocol: RemoteProtocol, draft: ConnectionCreateDraft): void;
  toSsh(draft: ConnectionCreateDraft): void;
}

export function switchConnectionCreateType(
  target: unknown,
  draft: ConnectionCreateDraft | (() => ConnectionCreateDraft),
  port: SwitchConnectionCreateTypePort
): boolean {
  if (!canSwitchCreateType(target)) return false;
  if (port.isBusy() || !port.isUnlocked()) return false;
  const resolvedDraft = typeof draft === 'function' ? draft() : draft;
  if (target === 'ssh') {
    port.toSsh(resolvedDraft);
    return true;
  }
  if (!otherConnectionsEnabled() || !isRemoteProtocol(target)) return false;
  port.toRemote(target, resolvedDraft);
  return true;
}
