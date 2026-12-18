const assert = require("node:assert/strict");

function readAtLeast(socket, size, label) {
  return new Promise((resolve, reject) => {
    let body = Buffer.alloc(0);
    const timer = setTimeout(() => onError(new Error(`${label}: received ${body.length}/${size} bytes`)), 3000);
    const onData = chunk => {
      body = Buffer.concat([body, chunk]);
      if (body.length < size) return;
      cleanup();
      resolve(body);
    };
    const onError = error => { cleanup(); reject(error); };
    const onClose = () => onError(new Error(`${label}: connection closed`));
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    socket.on("data", onData);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

function requestBytes(addressType, target, port) {
  let address;
  if (addressType === 1) {
    address = Buffer.from(target.split(".").map(Number));
  } else if (addressType === 3) {
    const body = Buffer.from(target, "utf8");
    address = Buffer.concat([Buffer.from([body.length]), body]);
  } else {
    assert.equal(addressType, 4);
    assert.equal(target, "::1");
    address = Buffer.alloc(16);
    address[15] = 1;
  }
  return Buffer.concat([Buffer.from([5, 1, 0, addressType]), address, Buffer.from([port >> 8, port & 255])]);
}

module.exports = {readAtLeast, requestBytes};
