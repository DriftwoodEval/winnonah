import { clientDetailRouter } from "~/server/api/routers/clients/clientDetail";
import { clientDirectoryRouter } from "~/server/api/routers/clients/clientDirectory";
import { clientFilesRouter } from "~/server/api/routers/clients/clientFiles";
import { clientMergeRouter } from "~/server/api/routers/clients/clientMerge";
import { clientOutreachRouter } from "~/server/api/routers/clients/clientOutreach";
import { clientQueuesRouter } from "~/server/api/routers/clients/clientQueues";
import { clientSearchRouter } from "~/server/api/routers/clients/clientSearch";
import { clientUpdateRouter } from "~/server/api/routers/clients/clientUpdate";
import { mergeRouters } from "~/server/api/trpc";

// The client router is split by topic into the files imported above. They are
// merged here, so callers still use `api.client.<procedure>`.
export const clientRouter = mergeRouters(
	clientDirectoryRouter,
	clientDetailRouter,
	clientQueuesRouter,
	clientMergeRouter,
	clientOutreachRouter,
	clientUpdateRouter,
	clientFilesRouter,
	clientSearchRouter,
);
