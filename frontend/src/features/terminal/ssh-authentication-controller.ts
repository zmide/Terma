import {promptTerminalAuthentication} from './terminal-interactive-auth';
import type {SshHostTrustChallenge, SshHostTrustMode} from '../settings/ssh-host-trust-dialog-service';

export interface SshAuthenticationPort {
  active(): boolean;
  name: string;
  send(value: Record<string, unknown>): void;
  confirmHost?(challenge: SshHostTrustChallenge, signal: AbortSignal): Promise<SshHostTrustMode>;
  cancelled?(): void;
  waiting?(): void;
}

/** One owner for SSH prompts and host confirmation on a single live socket. */
export function createSshAuthenticationController(port: SshAuthenticationPort) {
  let authentication: ReturnType<typeof promptTerminalAuthentication> | undefined;
  let hostConfirmation: AbortController | undefined;
  let disposed = false, cancelled = false;
  const active = () => !disposed && port.active();
  function cancel() {
    if (cancelled) return;
    cancelled = true;
    port.cancelled?.();
  }
  function handle(message: Record<string, unknown>): boolean {
    if (!active()) return false;
    if (message.type === 'terminal-host-trust') {
      if (message.state !== 'challenge' || typeof message.id !== 'string'
        || !/^[a-f0-9-]{36}$/.test(message.id) || !message.challenge
        || typeof message.challenge !== 'object' || Array.isArray(message.challenge)) return true;
      hostConfirmation?.abort();
      const controller = new AbortController();
      hostConfirmation = controller;
      port.waiting?.();
      void Promise.resolve().then(() => port.confirmHost?.(message.challenge as SshHostTrustChallenge,
        controller.signal) ?? null).catch(() => null).then(mode => {
        if (!active() || hostConfirmation !== controller) return;
        hostConfirmation = undefined;
        if (mode === null) cancel();
        port.send({type:'terminal-host-trust-reply', id:message.id,
          ...(mode === null ? {cancel:true} : {mode})});
      });
      return true;
    }
    if (message.type !== 'terminal-auth') return false;
    if (message.state === 'cancelled') cancel();
    if (message.state !== 'challenge') {
      authentication?.dispose(); authentication = undefined; return true;
    }
    authentication?.dispose();
    const prompt = promptTerminalAuthentication(message, port.name, active);
    authentication = prompt;
    port.waiting?.();
    void prompt.promise.then(answers => {
      if (!active() || authentication !== prompt) return;
      authentication = undefined;
      if (answers === null) cancel();
      port.send({type:'terminal-auth-reply', id:message.id,
        ...(answers === null ? {cancel:true} : {answers})});
    });
    return true;
  }
  return {
    handle,
    get busy() { return !!(authentication || hostConfirmation); },
    get cancelled() { return cancelled; },
    dispose() {
      if (disposed) return;
      if (authentication || hostConfirmation) cancel();
      disposed = true;
      authentication?.dispose(); authentication = undefined;
      hostConfirmation?.abort(); hostConfirmation = undefined;
    }
  };
}
