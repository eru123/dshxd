/**
 * Console output prefixed with the UTC time and the name of the writing component.
 */
export function createLogger(scope) {
  const line = (level, message) => `${new Date().toISOString().slice(11, 19)} [${scope}]${level ? ` ${level}` : ''} ${message}`;

  return {
    info: (message) => process.stdout.write(`${line('', message)}\n`),
    warn: (message) => process.stderr.write(`${line('WARN', message)}\n`),
    error: (message) => process.stderr.write(`${line('ERROR', message)}\n`),
  };
}
