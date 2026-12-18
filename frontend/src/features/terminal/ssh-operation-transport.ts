import {createSshAuthenticationController} from '@/features/terminal/ssh-authentication-controller';
import type {SshHostTrustChallenge, SshHostTrustMode} from '@/features/settings/ssh-host-trust-dialog-service';
import {apiErrorFromPayload} from '@/shared/api/public-errors';
export interface SshOperationTransportPort<T> {
  socket(): WebSocket;
  name: string;
  connectionId: number;
  request: Record<string, unknown>;
  resultType: string;
  errorType: string;
  progress?(value: Record<string, unknown>): boolean;
  result(value: unknown): value is T;
  confirmHost(challenge: SshHostTrustChallenge, signal: AbortSignal): Promise<SshHostTrustMode>;
}

export function runSshOperation<T>(port: SshOperationTransportPort<T>, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('SSH operation aborted', 'AbortError')); return; }
    const socket = port.socket();
    let settled = false;
    let timeout: ReturnType<typeof setTimeout>;
    const failure = (code: string) => apiErrorFromPayload({code, error_code:code, error:'SSH operation failed'}, 0, port.connectionId);
    function finish(error: unknown, result?: T) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      authentication.dispose();
      socket.removeEventListener('open', open);
      socket.removeEventListener('message', message);
      socket.removeEventListener('error', failed);
      socket.removeEventListener('close', failed);
      socket.close();
      if (error) reject(error); else resolve(result!);
    }
    const arm = (ms: number) => {
      clearTimeout(timeout);
      timeout = setTimeout(() => finish(failure('SSH_INTERACTIVE_AUTH_TIMEOUT')), ms);
    };
    const abort = () => finish(new DOMException('SSH operation aborted', 'AbortError'));
    const authentication = createSshAuthenticationController({
      active:() => !settled, name:port.name, confirmHost:port.confirmHost,
      waiting:() => arm(120_000),
      send(value) {
        if (settled) return;
        try {socket.send(JSON.stringify(value));}
        catch {finish(failure('SSH_CONNECTION_CLOSED')); return;}
        if (value.cancel === true) finish(failure('SSH_INTERACTIVE_AUTH_CANCELLED'));
        else arm(120_000);
      }
    });
    function open() {
      try {socket.send(JSON.stringify(port.request));}
      catch {finish(failure('SSH_CONNECTION_CLOSED'));}
    }
    function message(event: MessageEvent) {
      if (settled) return;
      if (typeof event.data !== 'string' || event.data.length > 65536) {failed(); return;}
      let value: Record<string, unknown>;
      try {value = JSON.parse(event.data);}
      catch {failed(); return;}
      if (!value || typeof value !== 'object' || Array.isArray(value)) {failed(); return;}
      if (authentication.handle(value)) return;
      if (port.progress?.(value)) {arm(120_000); return;}
      if (value.type === port.errorType) {
        finish(apiErrorFromPayload(value, 0, port.connectionId)); return;
      }
      if (value.type === port.resultType && port.result(value.result)) {
        finish(null, value.result); return;
      }
      failed();
    }
    function failed() {
      finish(failure(authentication.cancelled ? 'SSH_INTERACTIVE_AUTH_CANCELLED' : 'SSH_CONNECTION_CLOSED'));
    }
    signal?.addEventListener('abort', abort, {once:true});
    socket.addEventListener('open', open);
    socket.addEventListener('message', message);
    socket.addEventListener('error', failed);
    socket.addEventListener('close', failed);
    arm(20_000);
  });
}
