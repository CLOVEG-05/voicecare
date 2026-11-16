import { createDatabaseClient, createSiteContext, requireUser, errorResponse, BackendError } from './_qoder/backend.mjs';
import { createStorageClient } from './_qoder/storage.mjs';
import { application } from './routes.mjs';

// 应用自有 token 鉴权在 routes 内完成（老人零登录），不依赖平台 requireUser。
const handle = application({ db: createDatabaseClient(), storage: createStorageClient(), requireUser, BackendError });

Deno.serve(async request => {
  let context;
  try {
    context = createSiteContext(request);
    return await handle(context);
  } catch (error) {
    return errorResponse(error, context?.requestId);
  }
});