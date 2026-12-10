#!/usr/bin/env node
// The dshxd command, for the shell inside the container (an agent's included). It talks to the
// console through the control socket.
//
//   dshxd status
//   dshxd restart [--now] [--reason TEXT]
//   dshxd restart cancel
//   dshxd plugins update [--ref REF] [--force] [--restart idle|now|none]
import { controlRequest } from '../lib/control.js';

const USAGE = `Usage:
  dshxd status                      what runs, and the plugins checkout
  dshxd restart [--reason TEXT]     restart dsh once every session is idle
  dshxd restart --now               restart dsh right away (this ends any turn in progress)
  dshxd restart cancel              drop a restart that is waiting
  dshxd plugins update [--ref REF] [--force] [--restart idle|now|none]
                                    move the plugins checkout to the newest commit of REF
                                    (the saved branch, main by default), then restart dsh

Add --json to any command for the full answer.

Restart and update are for loading plugin changes. A restart "when idle" waits for the current
turn to end, so an agent that asks for one should finish its reply normally.`;

export function parse(argv) {
  const args = [...argv];
  const flags = {};
  const words = [];
  while (args.length > 0) {
    const arg = args.shift();
    if (arg === '--now' || arg === '--force') flags[arg.slice(2)] = true;
    else if (arg === '--reason' || arg === '--ref' || arg === '--restart') {
      if (args.length === 0) throw new Error(`${arg} needs a value`);
      flags[arg.slice(2)] = args.shift();
    } else if (arg === '--json') flags.json = true;
    else if (arg === '-h' || arg === '--help') flags.help = true;
    else if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
    else words.push(arg);
  }
  const command = words.join(' ');
  if (flags.help || command === '' || command === 'help') return { help: true };
  if (command === 'status') return { method: 'GET', path: '/v1/state' };
  if (command === 'restart') {
    return { method: 'POST', path: '/v1/restart', body: { when: flags.now ? 'now' : 'idle', reason: flags.reason ?? '' } };
  }
  if (command === 'restart cancel') return { method: 'POST', path: '/v1/restart/cancel', body: {} };
  if (command === 'plugins update') {
    return {
      method: 'POST',
      path: '/v1/plugins/update',
      body: { ref: flags.ref, force: Boolean(flags.force), restart: flags.restart ?? 'idle' },
    };
  }
  throw new Error(`unknown command "${command}"`);
}

/** One line a person can read, for each answer. */
export function describe(call, body) {
  if (!body.ok) return `dshxd: ${body.error}`;
  if (call.path === '/v1/state') {
    const lines = [
      `dsh ${body.installed ?? 'not installed'}: ${body.status}`,
      `plugins: ${body.plugins.dir} at ${body.plugins.commit?.slice(0, 7) ?? 'an unknown commit'}, following ${body.plugins.ref}${body.plugins.updatable ? '' : ' (not a git checkout, so it cannot be updated)'}`,
    ];
    if (body.restart.pending) lines.push(`restart waiting for idle sessions since ${body.restart.pending.requestedAt}`);
    if (body.restart.restarting) lines.push('restarting now');
    for (const problem of body.customization.problems) lines.push(`problem: ${problem}`);
    return lines.join('\n');
  }
  if (call.path === '/v1/restart') {
    return body.pending
      ? 'Restart queued. dsh restarts once every session is idle, this one included, and open pages reload by themselves. Finish your reply now.'
      : 'dsh is restarting now. Open pages reload by themselves once it is back.';
  }
  if (call.path === '/v1/restart/cancel') return body.cancelled ? 'The waiting restart was dropped.' : 'No restart was waiting.';
  const short = (sha) => sha?.slice(0, 7) ?? 'unknown';
  if (!body.changed) return `The plugins are already at the newest commit of ${body.ref} (${short(body.to)}). Nothing to restart.`;
  const restart = body.restart;
  const next = restart.skipped
    ? 'dsh was not restarted.'
    : restart.ok === false
      ? `dsh was not restarted: ${restart.error}`
      : restart.pending
        ? 'dsh restarts once every session is idle.'
        : 'dsh is restarting now.';
  return `Plugins moved from ${short(body.from)} to ${short(body.to)} on ${body.ref}. ${next}`;
}

async function main() {
  let call;
  try {
    call = parse(process.argv.slice(2));
  } catch (error) {
    console.error(`dshxd: ${error.message}\n\n${USAGE}`);
    return 2;
  }
  if (call.help) {
    console.log(USAGE);
    return 0;
  }
  const socket = process.env.DSHXD_SOCKET || '/run/dshxd/control.sock';
  let answer;
  try {
    answer = await controlRequest(socket, call.method, call.path, call.body);
  } catch (error) {
    console.error(`dshxd: the console did not answer on ${socket} (${error.code ?? error.message}). Is this the dshxd container?`);
    return 1;
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(answer.body, null, 2));
  else (answer.body.ok ? console.log : console.error)(describe(call, answer.body));
  return answer.body.ok ? 0 : 1;
}

// Run as a command, not when a test imports it.
if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/dshxd')) {
  process.exitCode = await main();
}
