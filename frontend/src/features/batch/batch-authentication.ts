import {createSshAuthenticationController} from '../terminal/ssh-authentication-controller';
import type {BatchPort, BatchScope, BatchRun} from './batch-model';

/** Only the current batch row may own the shared SSH verification dialog. */
export function createBatchAuthentication(port: BatchPort, scope: BatchScope,
  run: () => BatchRun | null, send: (message: Record<string, unknown>) => void) {
  let current: {id: number; controller: ReturnType<typeof createSshAuthenticationController>} | undefined;
  function clear(id?: number) {
    if (!current || (id !== undefined && id !== current.id)) return;
    current.controller.dispose();
    current = undefined;
  }
  return {
    handle(message: Record<string, unknown>) {
      if (message.type !== 'terminal-auth' && message.type !== 'terminal-host-trust') return false;
      const id = Number(message.connection_id), item = run()?.results[id];
      if (!Number.isSafeInteger(id) || !item || item.ok !== null) return true;
      if (!scope.valid() || !scope.active()) {
        clear();
        if (message.state === 'challenge' && typeof message.id === 'string')
          send({type:message.type === 'terminal-host-trust' ? 'terminal-host-trust-reply'
            : 'terminal-auth-reply', connection_id:id, id:message.id, cancel:true});
        return true;
      }
      if (current?.id !== id) {
        clear();
        current = {id, controller:createSshAuthenticationController({
          active:() => scope.valid() && scope.active() && run()?.running === true,
          name:item.name, confirmHost:port.confirmHost,
          send:value => send({...value, connection_id:id})
        })};
      }
      return current.controller.handle(message);
    },
    clear
  };
}
