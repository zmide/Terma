import {createTerminalAuthentication} from "./terminal-authentication-service";
import {authenticationError} from "./ssh-interactive-auth-service";

/** Commands stay parallel; interactive handshakes have one visible owner. */
export function createBatchAuthentication(send: (value: Record<string, unknown>) => void) {
  let tail = Promise.resolve(), disposed = false;
  let current: {id: number; authentication: ReturnType<typeof createTerminalAuthentication>; release(): void} | undefined;
  return {
    async acquire(id: number) {
      const previous = tail;
      let unlock = () => {};
      tail = new Promise<void>(resolve => {unlock = resolve;});
      await previous;
      if (disposed) {
        unlock();
        throw authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED");
      }
      const authentication = createTerminalAuthentication(value => send({
        ...(value as Record<string, unknown>), connection_id:id
      }));
      let released = false;
      const lifetime = setTimeout(() => release(), 20 * 60_000);
      lifetime.unref?.();
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(lifetime);
        authentication.dispose();
        if (current?.authentication === authentication) current = undefined;
        unlock();
      };
      current = {id, authentication, release};
      return {options:{
        authenticate:authentication.authenticate, confirmHost:authentication.confirmHost,
        signal:authentication.signal
      }, release};
    },
    reply(message: Record<string, unknown>) {
      if (!disposed && current && message.connection_id === current.id
        && (message.type === "terminal-auth-reply" || message.type === "terminal-host-trust-reply"))
        current.authentication.reply(message);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      current?.release();
    }
  };
}
