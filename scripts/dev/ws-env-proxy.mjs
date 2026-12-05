// Preload for running the live smoke tests (or the API with FEEDS=live) from behind an HTTPS proxy,
// such as a cloud coding sandbox:
//
//   NODE_OPTIONS="--use-env-proxy --import $PWD/scripts/dev/ws-env-proxy.mjs" \
//     LIVE_FEEDS=1 pnpm --filter @arb/feeds exec vitest run live
//
// `--use-env-proxy` makes Node's fetch and global agents honour HTTPS_PROXY / NO_PROXY, but the `ws`
// client dials with its own createConnection and so bypasses them. This routes those requests
// through https.globalAgent as well. It is a development aid only: nothing in the product imports
// it, and on a machine with direct internet access it is not needed.
import https from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';

const cjsHttps = createRequire(import.meta.url)('node:https');
for (const name of ['request', 'get']) {
  const original = cjsHttps[name];
  cjsHttps[name] = function patched(...args) {
    const options = args.find((a) => a !== null && typeof a === 'object' && !(a instanceof URL));
    if (
      options !== undefined &&
      typeof options.createConnection === 'function' &&
      options.agent == null
    ) {
      delete options.createConnection;
      options.agent = https.globalAgent;
    }
    return original.apply(this, args);
  };
}
syncBuiltinESMExports();
