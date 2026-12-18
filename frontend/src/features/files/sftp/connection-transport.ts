import {runSshOperation} from '@/features/terminal/ssh-operation-transport';
import type {SshHostTrustChallenge, SshHostTrustMode} from '@/features/settings/ssh-host-trust-dialog-service';
import type {SftpSessionSnapshot} from './connection-service';

interface SftpConnectTransportPort {
  socket(): WebSocket;
  name(id: number): string;
  quickToken(id: number): string;
  confirmHost(challenge: SshHostTrustChallenge, signal: AbortSignal): Promise<SshHostTrustMode>;
}

export function createSftpConnectTransport(port: SftpConnectTransportPort) {
  return (id: number, signal?: AbortSignal) => runSshOperation<SftpSessionSnapshot>({
    socket: port.socket, name: port.name(id), connectionId: id,
    request: {type:'sftp-connect', connectionId:id, ...(id < 0 ? {quickToken:port.quickToken(id)} : {})},
    resultType:'sftp-connected', errorType:'sftp-error',
    result: (value): value is SftpSessionSnapshot => !!value && typeof value === 'object'
      && 'connected' in value && value.connected === true,
    confirmHost: port.confirmHost
  }, signal);
}
