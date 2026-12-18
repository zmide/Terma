import {authenticationError} from "./ssh-interactive-auth-service";

interface StartOwner {ids: ReadonlySet<number>; controller: AbortController}
const pending = new Set<StartOwner>();

/** Register before queuing: an explicit stop also invalidates queued starts. */
export function ownForwardStart(ids: number[], external?: AbortSignal) {
  const controller = new AbortController();
  const owner: StartOwner = {ids:new Set(ids), controller};
  const abort = () => controller.abort();
  pending.add(owner);
  external?.addEventListener("abort", abort, {once:true});
  if (external?.aborted) abort();
  return {
    signal:controller.signal,
    check() {if (controller.signal.aborted) throw authenticationError("SSH_INTERACTIVE_AUTH_CANCELLED");},
    release() {pending.delete(owner); external?.removeEventListener("abort", abort);}
  };
}

/** No ids means an application-wide stop, including not-yet-running attempts. */
export function cancelForwardStarts(ids?: number[]) {
  const selected = ids && new Set(ids), cancelled = new Set<number>();
  for (const owner of pending) {
    if (selected && ![...owner.ids].some(id => selected.has(id))) continue;
    owner.ids.forEach(id => cancelled.add(id));
    owner.controller.abort();
  }
  return [...cancelled];
}
