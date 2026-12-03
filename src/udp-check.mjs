import { createSocket } from 'node:dgram';

// The testnet node and the private network's local nodes find each other over UDP (HyperDHT), even on 127.0.0.1.
// One datagram from this machine to itself shows whether the system lets this process send UDP at all.
export async function checkUdp({ timeoutMs = 2000, socket = () => createSocket('udp4') } = {}) {
  const udp = socket();
  try {
    return await new Promise(resolve => {
      const timer = setTimeout(() => resolve({ ok: false, code: 'ETIMEDOUT' }), timeoutMs);
      const done = result => { clearTimeout(timer); resolve(result); };
      udp.once('error', error => done({ ok: false, code: error.code ?? 'EUDP' }));
      udp.once('message', () => done({ ok: true }));
      udp.bind(0, '127.0.0.1', () => {
        const { port } = udp.address();
        udp.send(Buffer.from('udp-check'), port, '127.0.0.1', error => { if (error) done({ ok: false, code: error.code ?? 'EUDP' }); });
      });
    });
  } finally {
    try { udp.close(); } catch {}
  }
}

// Only an error from the system proves UDP is refused. A datagram that did not arrive in time proves nothing.
export const udpRefused = result => !result.ok && result.code !== 'ETIMEDOUT';

export function udpBlockedMessage(code) {
  return 'This machine does not let the app send UDP (' + code + '). The testnet node and the private network find peers ' +
    'over UDP, even on 127.0.0.1, so neither can sync here. Run the Challenge on a machine or VM that allows UDP.';
}
