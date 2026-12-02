import { WorkerEntrypoint } from 'cloudflare:workers';
import app, { handleInternalOwnerRequest } from './index.js';
import { errorResponse } from './utils/auth.js';

export class MemosOwnerEntrypoint extends WorkerEntrypoint {
  async fetch() {
    // Public-style HTTP fetch without explicit RPC memosUserId is never accepted.
    return errorResponse('Direct HTTP fetch on MemosOwnerEntrypoint is forbidden', 403);
  }

  async handleOwnerRequest(memosUserId, request) {
    return handleInternalOwnerRequest(this.env, this.ctx, memosUserId, request);
  }
}

export default app;
