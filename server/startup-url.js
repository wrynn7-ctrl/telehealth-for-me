'use strict';
// Prints the address Telehealth.bat opens in the browser when the server
// starts. Set "startupUrl" in data/config.json to change it, for example
//   "startupUrl": "https://telehealth.yourdomain.com/provider"
// Without the setting it is the provider page on this computer.
const config = require('./config').load();

const fallback = `http://localhost:${config.port}/provider`;
let url = fallback;
if (typeof config.startupUrl === 'string' && config.startupUrl.trim()) {
  try {
    const parsed = new URL(config.startupUrl.trim());
    // Only plain web addresses, and nothing the Windows command line would
    // treat specially.
    if (/^https?:$/.test(parsed.protocol) && !/[\s"&|<>^%]/.test(parsed.href)) url = parsed.href;
  } catch {
    /* not a valid address: use the default */
  }
}
console.log(url);
