import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Prose in this repository follows one rule a script can check: no em dash and no en dash,
// anywhere. A comma, a period, a colon, parentheses or a hyphen stands in for one. The other
// writing rules are about tone, and those have to be read for.
const root = fileURLToPath(new URL('../../', import.meta.url));
const dash = /[\u2013\u2014]/;
const leftOut = ['.git', 'node_modules'];

function filesUnder(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return leftOut.includes(entry.name) ? [] : filesUnder(full);
    return entry.isFile() ? [full] : [];
  });
}

test('no file in the repository carries an em dash or an en dash', () => {
  const found = [];
  for (const file of filesUnder(root)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (dash.test(line)) found.push(`${path.relative(root, file)}:${index + 1}`);
    });
  }
  assert.deepEqual(found, [], 'write a comma, a period, a colon, parentheses or a hyphen instead');
});
