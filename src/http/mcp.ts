/**
 * MCP over Streamable HTTP, stateless: one transport and server per request,
 * so cold starts never break a session.
 */

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { createServer, type ServerServices } from "../server.ts";
import type { ToolContext } from "../tools/context.ts";

/**
 * Hard cap for one invocation. Workers allow 30 s of wall time on the free
 * plan; stop at 25 s to leave room to serialise the response.
 */
export const MCP_TIMEOUT_MS = 25_000;

export async function handleMcp(
    request: Request,
    ctx: ToolContext,
    services: ServerServices,
    timeoutMs: number = MCP_TIMEOUT_MS
): Promise<Response> {
    const transport = new WebStandardStreamableHTTPServerTransport({
        enableJsonResponse: true,
    });
    const server = createServer(ctx, services);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
            reject(new Error(`Request timed out after ${String(timeoutMs)}ms`));
        }, timeoutMs);
    });
    try {
        await server.connect(transport);
        return await Promise.race([transport.handleRequest(request), timeout]);
    } catch (error) {
        return new Response(
            JSON.stringify({
                jsonrpc: "2.0",
                error: {
                    code: -32603,
                    message:
                        error instanceof Error
                            ? error.message
                            : "Internal server error",
                },
                id: null,
            }),
            { status: 500, headers: { "content-type": "application/json" } }
        );
    } finally {
        clearTimeout(timer);
        await server.close().catch(() => undefined);
    }
}
