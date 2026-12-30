import { MeetingRoom } from "./meetingRoom";

export { MeetingRoom };

export function isWebSocketRoute(pathname: string): boolean {
    return pathname === "/ws" || pathname.startsWith("/ws/");
}

export function extractRoomName(pathname: string): string {
    const stripped = pathname.replace(/^\/ws\/?/, "");
    const segments = stripped.split("/").filter(Boolean);
    return segments.pop() || "default-room";
}

export async function handleWebSocketRequest(
    request: Request,
    ctx: ExecutionContext
): Promise<Response> {
    const url = new URL(request.url);
    const roomName = extractRoomName(url.pathname);
    const stub = ctx.exports.MeetingRoom.getByName(roomName);
    return stub.fetch(request);
}

const wsWorker = {
    async fetch(request: Request, _env: unknown, ctx: ExecutionContext): Promise<Response> {
        const url = new URL(request.url);
        if (isWebSocketRoute(url.pathname)) {
            return handleWebSocketRequest(request, ctx);
        }
        return new Response("Not Found", { status: 404 });
    },
};

export default wsWorker;
