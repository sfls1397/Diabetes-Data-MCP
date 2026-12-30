"use strict";

const SIGN_IN = /\/(?:AuthenticatePublisherAccount|LoginPublisherAccountById)$/;
const SESSION = "/LoginPublisherAccountById";
const MAX_RETRY_MS = 150_000;

module.exports = function installDexcomDeadline(http, timeoutMs = 15_000) {
  let signInRefused = false;
  http.interceptors.request.use((config) => {
    config.signal = AbortSignal.timeout(timeoutMs);
    return config;
  });
  http.interceptors.response.use((response) => {
    if (response.config?.url?.endsWith(SESSION)) signInRefused = false;
    return response;
  }, (error) => {
    const status = error.response?.status;
    const refused = Number.isInteger(status) && status >= 400 && status <= 500;
    if (refused && SIGN_IN.test(error.config?.url ?? "")) signInRefused = true;
    const reason = error.config?.signal?.aborted ? "deadline" : Number.isInteger(status) ? `HTTP ${status}` : "transport";
    process.stderr.write(`nightscout-connect: Share request failed (${reason})\n`);
    return Promise.reject(error);
  });
  return (fallback) => (attempt) => {
    const delay = fallback(attempt);
    return signInRefused ? delay : Math.min(delay, MAX_RETRY_MS);
  };
};
