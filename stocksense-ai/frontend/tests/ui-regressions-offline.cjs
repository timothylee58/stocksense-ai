'use strict';

// Next's documented-in-source font test seam: no Google CSS/font downloads.
module.exports = {
  'https://fonts.googleapis.com/css2?family=Newsreader:ital,wght@0,200..800;1,200..800&display=swap':
    "@font-face { font-family: 'Newsreader'; src: local('Georgia'); font-style: normal; font-weight: 200 800; } @font-face { font-family: 'Newsreader'; src: local('Georgia Italic'); font-style: italic; font-weight: 200 800; }",
  'https://fonts.googleapis.com/css2?family=Inter:wght@100..900&display=swap':
    "@font-face { font-family: 'Inter'; src: local('Arial'); font-style: normal; font-weight: 100 900; }",
  'https://fonts.googleapis.com/css2?family=Space+Mono:wght@400;700&display=swap':
    "@font-face { font-family: 'Space Mono'; src: local('Menlo'); font-style: normal; font-weight: 400 700; }",
};

// Preloaded ONLY in the isolated Next child. Block outbound TCP before any app
// code runs, including server-side fetch/HTTPS; never contact an actual API.
if (process.env.STOCKSENSE_UI_OFFLINE === '1') {
  const net = require('node:net');
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = first && typeof first === 'object' ? first : { port: first, host: args[1] };
    const host = options.host || 'localhost';
    if (!['127.0.0.1', 'localhost', '::1'].includes(host) || Number(options.port) !== 8899) {
      throw new Error(`UI harness blocked outbound connection: ${host}:${options.port || 'socket'}`);
    }
    return connect.apply(this, args);
  };
}
