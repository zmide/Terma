// UI-only protocol adapter. Authentication and network boundaries are covered
// by the real WebSocket integration checks; these fixtures own their API state.
function installSshOperationUiFixture(request) {
  const Original = window.WebSocket;
  window.WebSocket = class extends EventTarget {
    constructor(url) {
      super();
      const route = new URL(url, location.href).pathname;
      if (!['/ws/sftp-connect', '/ws/forward-start'].includes(route)) return new Original(url);
      this.sftp = route === '/ws/sftp-connect';
      this.closed = false;
      queueMicrotask(() => { if (!this.closed) this.dispatchEvent(new Event('open')); });
    }
    send(text) {
      const message = JSON.parse(text);
      const route = this.sftp ? `/api/connections/${message.connectionId}/sftp/session`
        : message.forwardId ? `/api/forwards/${message.forwardId}/start`
          : `/api/connections/${message.connectionId}/start-forwards`;
      Promise.resolve().then(() => request(route, {method:'POST', body:'{}'})).then(() => {
        if (!this.closed) this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({
          type:this.sftp ? 'sftp-connected' : 'forward-started', result:this.sftp ? {connected:true} : {ok:true}
        })}));
      }, error => {
        if (!this.closed) this.dispatchEvent(new MessageEvent('message', {data:JSON.stringify({
          type:this.sftp ? 'sftp-error' : 'forward-error', code:error?.code || 'request_failed'
        })}));
      });
    }
    close() { this.closed = true; }
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    static CLOSING = 2;
  };
  return Original;
}

module.exports = {installSshOperationUiFixture};
