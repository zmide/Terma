import {settingsServices} from './installed-services';
import {chooseModal} from '@/shared/workspace-prompts';
import {tr} from '@/shared/i18n/workspace-bootstrap';
import {notify} from '@/features/efficiency/notification-actions';
import {hasAvailableUpdate, isVerifiedUpdatePackage, updateReleaseIdentity, type UpdateRecord} from './update-status-model';

interface UpdatePromptPort {
  current(): UpdateRecord | null;
  wait?(): Promise<void>;
  choose(ready: boolean, version: string): Promise<'update' | 'later' | 'skip' | undefined>;
  download(): Promise<void>;
  install(): Promise<void>;
  ignore(): Promise<unknown>;
  managed(): void;
  failed(error: unknown): void;
}

/** Deferral lasts for this app/page session; skipping is persisted by the checker. */
export function createUpdatePrompts(port: UpdatePromptPort) {
  const deferred = new Set<string>();
  const shown = new Set<string>();
  let active = false;
  async function show(manual = false) {
    const update = port.current();
    if (!update || !hasAvailableUpdate(update) ||
        update.error || (!manual && update.update_ignored)) return;
    const identity = updateReleaseIdentity(update);
    const ready = isVerifiedUpdatePackage(update, update.download_status || {});
    const stage = `${identity}:${ready ? 'ready' : 'available'}`;
    if (active || !manual && (deferred.has(identity) || shown.has(stage))) return;
    active = true;
    shown.add(stage);
    try {
      await port.wait?.();
      if (identity !== updateReleaseIdentity(port.current()) || !hasAvailableUpdate(port.current())) return;
      const choice = await port.choose(ready, String(update.latest_version || '').replace(/^v/i, ''));
      if (identity !== updateReleaseIdentity(port.current())) return;
      if (choice === 'skip') { await port.ignore(); deferred.add(identity); }
      else if (choice !== 'update') deferred.add(identity);
      else if (update.download_status?.managed_by === 'fnos') port.managed();
      else if (ready) await port.install();
      else {
        // The download completion owns the second prompt, after this one closes.
        active = false;
        await port.download();
      }
    } catch (error) { port.failed(error); }
    finally { active = false; }
  }
  return {show};
}

let prompts: ReturnType<typeof createUpdatePrompts> | undefined;

/** Never replace an authentication/editing dialog or ask while the app is in the background. */
function waitForPromptSlot(): Promise<void> {
  const free = () => !document.hidden && ![...document.querySelectorAll(
    '#modal:not([hidden]),#quickPanel:not([hidden]),[role="dialog"]:not([hidden])')].some(element => element.checkVisibility());
  if (free()) return Promise.resolve();
  return new Promise(resolve => {
    const observer = new MutationObserver(check);
    function check() {
      if (!free()) return;
      observer.disconnect();
      document.removeEventListener('visibilitychange', check);
      resolve();
    }
    observer.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ['hidden', 'class']});
    document.addEventListener('visibilitychange', check);
    check();
  });
}

export function showUpdatePrompt(manual = false) {
  const current = settingsServices.termaUpdateStatus?.current();
  if (!current) return Promise.resolve();
  prompts ??= createUpdatePrompts({
    current: () => settingsServices.termaUpdateStatus.current(),
    wait: waitForPromptSlot,
    choose: (ready, version) => chooseModal(
      () => tr(ready ? 'settings:updates.ready_title' : 'settings:updates.available_title', {version}),
      () => tr(ready ? 'settings:updates.ready_message' : 'settings:updates.available_message'),
      [
        {label: () => tr(ready ? 'settings:updates.install_now' : 'settings:updates.update_now'), value: 'update' as const, className: 'primary'},
        {label: () => tr('settings:updates.remind_next_open'), value: 'later' as const},
        {label: () => tr('settings:updates.skip_version'), value: 'skip' as const}
      ]),
    download: () => settingsServices.termaUpdateDownloads.download(false, async () => true),
    install: async () => {
      const status = settingsServices.termaUpdateStatus.current()?.download_status;
      if (status?.can_open || status?.can_open_directory)
        await settingsServices.termaUpdateDownloads.openPackage(async () => true);
      else {
        await settingsServices.termaSettingsNavigation.open('settings-about');
        notify(tr('settings:updates.installer_ready_hint'), 'info');
      }
    },
    ignore: () => settingsServices.termaUpdateStatus.setIgnored(true),
    managed: () => { void settingsServices.termaSettingsNavigation.open('settings-about'); },
    failed: error => notify(error instanceof Error ? error.message : tr('settings:updates.unknown_error'), 'error')
  });
  return prompts.show(manual);
}
