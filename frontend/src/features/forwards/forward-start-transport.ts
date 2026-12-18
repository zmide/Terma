import {runSshOperation} from '@/features/terminal/ssh-operation-transport';
import {apiErrorFromPayload} from '@/shared/api/public-errors';
import type {Api} from '../operations/operations-types';
import type {Connection} from './forward-model';
import type {SshHostTrustChallenge, SshHostTrustMode} from '../settings/ssh-host-trust-dialog-service';

interface ForwardStartTransportPort {
  api: Api;
  connections(): Connection[];
  owner(): {key: string} | null | undefined;
  alive(owner: {key: string}): boolean;
  socket(): WebSocket;
  events: Pick<Window, 'addEventListener' | 'removeEventListener'>;
  confirmHost(challenge: SshHostTrustChallenge, signal: AbortSignal): Promise<SshHostTrustMode>;
}

export function createForwardStartTransport(port: ForwardStartTransportPort) {
  const pending = new Set<{key: string | undefined; controller: AbortController}>();
  const api: Api = async (url, options) => {
    const rule = options?.method === 'POST' && /^\/api\/forwards\/([1-9]\d*)\/start$/.exec(url);
    const group = options?.method === 'POST' && /^\/api\/connections\/([1-9]\d*)\/start-forwards$/.exec(url);
    if (!rule && !group) return port.api(url, options);
    const forwardId = rule ? Number(rule[1]) : undefined;
    const connectionId = group ? Number(group[1]) : undefined;
    const connection = port.connections().find(value => connectionId === undefined
      ? value.forwards.some(forward => forward.id === forwardId) : value.id === connectionId);
    if (!connection || !Number.isSafeInteger(forwardId ?? connectionId))
      throw apiErrorFromPayload({error:'Forward not found', code:'request_failed'}, 0);
    const owner = port.owner(), controller = new AbortController();
    const attempt = {key:owner?.key, controller};
    const abort = () => controller.abort();
    options?.signal?.addEventListener('abort', abort, {once:true});
    port.events.addEventListener('pagehide', abort);
    if (options?.signal?.aborted || owner && !port.alive(owner)) abort();
    pending.add(attempt);
    try {
      return await runSshOperation<{ok: true}>({
        socket:port.socket, name:connection.name, connectionId:connection.id,
        request:{type:'forward-start', ...(forwardId === undefined ? {connectionId} : {forwardId})},
        resultType:'forward-started', errorType:'forward-error',
        result:(value): value is {ok:true} => !!value && typeof value === 'object' && 'ok' in value && value.ok === true,
        confirmHost:port.confirmHost
      }, controller.signal);
    } finally {
      pending.delete(attempt);
      options?.signal?.removeEventListener('abort', abort);
      port.events.removeEventListener('pagehide', abort);
    }
  };
  return {
    api,
    cancelOwner(key: string) {for (const attempt of pending) if (attempt.key === key) attempt.controller.abort();}
  };
}
