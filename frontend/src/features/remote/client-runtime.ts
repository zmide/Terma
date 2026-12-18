import {onPageExit} from '@/shared/page-lifecycle';
import {sharedServices} from '@/shared/installed-services';
import {remoteServices} from '@/features/remote/installed-services';
import {$} from '@/shared/workspace-dom';
import { createRemoteClientService, clientAvailability, normalizedVncClientMode, type RemoteClientProtocol, type RemoteClientMode } from './client-service';
import { createRemoteLaunchService, type RemoteLaunchPort } from './launch-service';
import { remoteManagementHost } from './remote-host';
import {runSshOperation} from '@/features/terminal/ssh-operation-transport';
import type {SshHostTrustChallenge, SshHostTrustMode} from '@/features/settings/ssh-host-trust-dialog-service';



const clientPort: RemoteLaunchPort = {
  nativeAndroid: () => document.documentElement.dataset.termaDistribution === 'android',
  api: remoteManagementHost.api, tr: remoteManagementHost.tr, notify: remoteManagementHost.notify,
  profile: remoteManagementHost.profile,
  ensureAuthorized: scopes => sharedServices.termaDesktopIntegration.ensure(scopes),
  setBusy: (button, busy, label) => sharedServices.termaUiActions.setButtonBusy(button, busy, label),
  reopen: id => remoteServices.termaRemoteDesktop.open(id, false),
  clientReason: (item, diagnostics, protocol) => remoteServices.termaRemoteDesktop.presentation.reason(item, diagnostics, protocol),
  setStatus(state, message) {
    const status = $('remoteDesktopStatus');
    if (!status) return;
    status.className = `connection-test-status ${state}`;
    status.textContent = message;
  },
  managementConnectionId: profile => remoteServices.termaRemoteManagement.connectionId(profile),
  readXdmcp: id => remoteManagementHost.api(`/api/remote-profiles/${Number(id)}/xdmcp/server`) as ReturnType<RemoteLaunchPort['readXdmcp']>,
  cleanupXdmcp: id => remoteServices.termaRemoteManagement.protocol.operate(id, 'xdmcp', 'cleanup-sessions')
};

export function installRemoteClientRuntime(confirmHost: (challenge: SshHostTrustChallenge, signal: AbortSignal) => Promise<SshHostTrustMode>) {
  let feature: ReturnType<typeof createRemoteClientService> | undefined;
  let launcher: ReturnType<typeof createRemoteLaunchService> | undefined;
  const current = () => feature ||= createRemoteClientService(clientPort);
  const lifecycle = new AbortController();
  const currentLauncher = () => launcher ||= createRemoteLaunchService({
    ...clientPort,
    launchAndroidXdmcp:profile => runSshOperation({
      socket:() => new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws/android/xdmcp`),
      name:profile.name || profile.host || String(profile.id), connectionId:Number(profile.options?.ssh_connection_id || 0),
      request:{type:'android-xdmcp-start', profileId:profile.id},
      resultType:'android-xdmcp-started', errorType:'android-xdmcp-error', confirmHost,
      progress:value => value.type === 'android-xdmcp-pending' &&
        ['confirmation', 'authentication', 'display'].includes(String(value.stage)),
      result:(value): value is {protocol:'xdmcp'; native_android:true; connected:true} =>
        !!value && typeof value === 'object' && 'protocol' in value && value.protocol === 'xdmcp' &&
        'native_android' in value && value.native_android === true && 'connected' in value && value.connected === true
    }, lifecycle.signal)
  }, current());
  remoteServices.termaRemoteClients = {
    diagnostics: () => current().diagnostics(),
    install: (id, protocol, button) => current().install(id, protocol, button),
    launch: (id, key, button, clientModeOverride, temporaryCredentials) => currentLauncher().launch(id, key, button, clientModeOverride, temporaryCredentials),
    clientAvailability,
    normalizedVncClientMode,
    dispose: () => {
      lifecycle.abort();
      launcher?.dispose();
      feature?.dispose();
    }
  };
  onPageExit( () => {
    lifecycle.abort();
    launcher?.dispose();
    feature?.dispose();
  });
}



export interface InstalledFeaturesRemoteClientRuntimeServices {
  termaRemoteClients: {
      diagnostics(): Promise<import('./client-service').RemoteClientDiagnostics>;
      install(id: number, protocol: RemoteClientProtocol, button?: HTMLElement | null): Promise<unknown>;
      launch(id: number, key?: string, button?: HTMLElement | null, clientModeOverride?: string, temporaryCredentials?: Record<string, unknown>): Promise<unknown>;
      clientAvailability: typeof clientAvailability;
      normalizedVncClientMode(options?: Record<string, unknown>): RemoteClientMode;
      dispose(): void;
    };
}
