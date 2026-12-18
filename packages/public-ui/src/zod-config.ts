import { config } from 'zod';

// zod probes `new Function` when it builds a schema, to compile faster validators. The site's
// CSP forbids eval, so turn that off before any schema is built:
// same results, no CSP violation. Import this module first.
config({ jitless: true });
