import type {IncomingMessage} from "node:http";
import type {Socket} from "node:net";
import {isAndroidLocalRequest} from "./infrastructure/android-local-request";
import {handleSshOperationUpgrade} from "./services/ssh-operation-service";
import {launchAndroidXdmcp} from "./services/android-xdmcp-service";

/** Shared authentication has already run. Native mutation additionally needs the exact app Origin. */
export function handleAndroidXdmcpUpgrade(req: IncomingMessage, socket: Socket, dependencies: {
  profile(id: number): Parameters<typeof launchAndroidXdmcp>[0];
  connection(id: number): Parameters<typeof launchAndroidXdmcp>[1];
  completed(id: number): void;
}) {
  if (!isAndroidLocalRequest(req)) return socket.destroy();
  return handleSshOperationUpgrade(req, socket, {
    requestType:"android-xdmcp-start", resultType:"android-xdmcp-started",
    errorType:"android-xdmcp-error", errorMessage:"Android XDMCP could not continue",
    validate:message => Object.keys(message).every(key => key === "type" || key === "profileId") &&
      Number.isSafeInteger(message.profileId) && Number(message.profileId) > 0,
    async perform(message, authentication, emit) {
      const profile = dependencies.profile(Number(message.profileId));
      const connection = dependencies.connection(Number(profile.options?.ssh_connection_id));
      const owner = await launchAndroidXdmcp(profile, connection, authentication,
        stage => emit({type:"android-xdmcp-pending", stage}));
      try {dependencies.completed(profile.id); return owner.result;}
      catch (error) {owner.close(); throw error;}
    }
  });
}
