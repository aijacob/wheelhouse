// Structured security log: one JSON line per event on stdout, for whatever
// collects container logs (docker logs, Loki, Better Stack, Axiom...).
// Never logs passwords, tokens, codes or email addresses.

const enabled = process.env.NODE_ENV !== 'test';

export function securityLog(event, fields = {}) {
  if (!enabled) return;
  process.stdout.write(`${JSON.stringify({ t: new Date().toISOString(), level: 'security', event, ...fields })}\n`);
}

export function errorLog(event, err, fields = {}) {
  if (!enabled) return;
  process.stderr.write(`${JSON.stringify({ t: new Date().toISOString(), level: 'error', event, message: err?.message, stack: err?.stack, ...fields })}\n`);
}
