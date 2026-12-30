import vinextHandler from "vinext/server/fetch-handler";
import { handleWebSocketRequest, isWebSocketRoute, MeetingRoom } from "./wsEntry";

export { MeetingRoom };

const worker = {
    async fetch(request: Request, env: unknown, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        if (isWebSocketRoute(url.pathname)) {
            return handleWebSocketRequest(request, ctx);
        }
        return vinextHandler.fetch(request, env, ctx);
    },
};

export default worker;
