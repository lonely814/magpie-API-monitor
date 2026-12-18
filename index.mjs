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

export default {
  id: "magpie-api-monitor",
  server: async (input, options) => {
    const key = optionsKey(options);
    if (!started) {
      started = startServer({
        port: portOf(options),
        configDir: input?.directory,
        options: options || {},
      }).catch((error) => {
        started = null;
        startedKey = "";
        throw error;
      });
      startedKey = key;
    } else if (key !== startedKey) {
      const previous = started;
      startedKey = key;
      started = previous
        .then((s) => s.close())
        .then(() =>
          startServer({
            port: portOf(options),
            configDir: input?.directory,
            options: options || {},
          }),
        )
        .catch((error) => {
          started = null;
          startedKey = "";
          throw error;
        });
    }
    const s = await started;
    return { port: s.port };
  },
};
