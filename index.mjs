// Magpie plugin host entry. The Bun host calls `server(input, options)`; the
// local service stays up on 127.0.0.1 for as long as the plugin is enabled.

import { startServer } from "./lib/server.mjs";

let started = null;
let startedKey = "";

function optionsKey(options) {
  return JSON.stringify([options?.port]);
}

function portOf(options) {
  const n = Number(options?.port);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : undefined;
}

function launch(input, options) {
  return startServer({
    port: portOf(options),
    configDir: input?.directory,
    options: options || {},
  });
}

export default {
  id: "magpie-api-monitor",
  server: async (input, options) => {
    const key = optionsKey(options);
    const fail = (error) => {
      started = null;
      startedKey = "";
      throw error;
    };
    if (!started) {
      started = launch(input, options).catch(fail);
      startedKey = key;
    } else if (key !== startedKey) {
      startedKey = key;
      started = started
        .then((s) => s.close())
        .then(() => launch(input, options))
        .catch(fail);
    }
    const s = await started;
    return { port: s.port };
  },
};
