import { handleSyncRequest } from './handler.ts'
import type { SyncWorkerEnv } from './types.ts'

export default {
	async fetch(request: Request, env: SyncWorkerEnv): Promise<Response> {
		return handleSyncRequest(request, env)
	},
}
