/**
 * REST routes for every MCP tool, declared with createRoute so
 * /openapi.json is generated from the same Zod schemas the MCP tools use
 * (contracts.md section 2, rule 1). One schema, two surfaces.
 */

import type * as zod from "zod";
import { CompareSnapshots, compareSnapshots } from "../tools/compare.ts";
import type { ToolContext } from "../tools/context.ts";
import {
    DiscoverSiteStructure,
    discoverSiteStructure,
} from "../tools/discover.ts";
import { GetArchivedUrl, getArchivedUrl } from "../tools/retrieve.ts";
import { SaveUrl, saveUrl } from "../tools/save.ts";
import { ListScreenshots, listScreenshots } from "../tools/screenshots.ts";
import { SearchArchives, searchArchives } from "../tools/search.ts";
import { CheckArchiveStatus, checkArchiveStatus } from "../tools/status.ts";
import {
    createRoute,
    errorResponses,
    protectedRoute,
    z,
    type App,
    type AppContext,
    type RouteModule,
} from "./kit.ts";

/** Every tool answers { success, message, ...tool-specific fields }. */
export const ToolResult = z
    .looseObject({
        success: z.boolean(),
        message: z.string(),
    })
    .openapi("ToolResult");

interface ToolSpec<S extends zod.ZodType> {
    name: string;
    operationId: string;
    summary: string;
    schema: S;
    run: (
        input: zod.output<S>,
        ctx: ToolContext
    ) => Promise<{ success: boolean; message: string }>;
}

/** A tool with its input type erased: `run` re-parses through the schema. */
export interface ErasedTool {
    name: string;
    operationId: string;
    summary: string;
    schema: zod.ZodType;
    run: (
        input: unknown,
        ctx: ToolContext
    ) => Promise<{ success: boolean; message: string }>;
}

function spec<S extends zod.ZodType>(s: ToolSpec<S>): ErasedTool {
    return { ...s, run: (input, ctx) => s.run(s.schema.parse(input), ctx) };
}

export const TOOL_SPECS: readonly ErasedTool[] = [
    spec({
        name: "get_archived_url",
        operationId: "getArchivedUrl",
        summary: "Retrieve a snapshot as Markdown, text, cleaned HTML or raw",
        schema: GetArchivedUrl,
        run: getArchivedUrl,
    }),
    spec({
        name: "compare_snapshots",
        operationId: "compareSnapshots",
        summary: "Semantic diff of two snapshots",
        schema: CompareSnapshots,
        run: compareSnapshots,
    }),
    spec({
        name: "discover_site_structure",
        operationId: "discoverSiteStructure",
        summary: "Map archived URLs under a site, grouped by path",
        schema: DiscoverSiteStructure,
        run: discoverSiteStructure,
    }),
    spec({
        name: "search_archives",
        operationId: "searchArchives",
        summary: "Search the CDX index",
        schema: SearchArchives,
        run: searchArchives,
    }),
    spec({
        name: "check_archive_status",
        operationId: "checkArchiveStatus",
        summary: "Capture statistics for a URL",
        schema: CheckArchiveStatus,
        run: checkArchiveStatus,
    }),
    spec({
        name: "list_screenshots",
        operationId: "listScreenshots",
        summary: "List archived screenshots",
        schema: ListScreenshots,
        run: listScreenshots,
    }),
    spec({
        name: "save_url",
        operationId: "saveUrl",
        summary: "Archive a URL with SavePageNow",
        schema: SaveUrl,
        run: saveUrl,
    }),
];

export function toolPath(name: string): string {
    return `/api/tools/${name}`;
}

/** Build the tools module. `contextFor` creates a ToolContext per request. */
export function toolRoutes(
    contextFor: (c: AppContext) => ToolContext
): RouteModule {
    return {
        name: "tools",
        register(app: App) {
            for (const tool of TOOL_SPECS) {
                const route = createRoute({
                    method: "post",
                    path: toolPath(tool.name),
                    operationId: tool.operationId,
                    summary: tool.summary,
                    tags: ["Tools"],
                    ...protectedRoute,
                    request: {
                        body: {
                            required: true,
                            content: {
                                "application/json": { schema: tool.schema },
                            },
                        },
                    },
                    responses: {
                        200: {
                            description: `Result of the ${tool.name} tool. success is false when the archive could not answer.`,
                            content: {
                                "application/json": { schema: ToolResult },
                            },
                        },
                        ...errorResponses,
                    },
                });
                app.openapi(route, async (c) => {
                    const result = await tool.run(
                        c.req.valid("json"),
                        contextFor(c)
                    );
                    return c.json(result, 200);
                });
            }
        },
    };
}
