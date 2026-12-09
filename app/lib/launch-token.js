// dsh prints a launch URL (`http://127.0.0.1:3079/?token=...`) when it starts. Presenting that
// token once is what turns a browser into an authenticated session, so the proxy reads it off
// dsh's output and presents it on the browser's behalf.
const TOKEN_IN_LINE = /[?&]token=([A-Za-z0-9._~-]{8,})/g;

/**
 * Holds the launch token of the running dsh process.
 *
 * `fixed` is a token supplied through the environment. When set it is used as is and dsh's
 * output is not read.
 */
export function createLaunchToken(fixed = '') {
  let current = fixed || '';

  return {
    /** True when the token comes from the environment rather than dsh's output. */
    fixed: Boolean(current),
    get: () => current,

    /** Forgets the token read from dsh's output. Call it before a restart prints a new one. */
    reset: () => {
      current = fixed || '';
    },

    /** Reads the token out of one line of dsh output. Returns true when the line carried one. */
    readFromLine(line) {
      if (fixed) return false;
      let found = null;
      for (const match of line.matchAll(TOKEN_IN_LINE)) found = match[1];
      if (found === null) return false;
      current = found;
      return true;
    },
  };
}
