"use strict";

module.exports = function installDexcomDeadline(http, timeoutMs = 15_000) {
  http.interceptors.request.use((config) => {
    config.signal = AbortSignal.timeout(timeoutMs);
    return config;
  });
  http.interceptors.response.use(undefined, (error) => {
    const status = error.response?.status;
    const reason = error.config?.signal?.aborted ? "deadline" : Number.isInteger(status) ? `HTTP ${status}` : "transport";
    process.stderr.write(`nightscout-connect: Share request failed (${reason})\n`);
    return Promise.reject(error);
  });
};
