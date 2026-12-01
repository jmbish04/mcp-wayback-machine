/**
 * find_change_timestamp — binary search across a URL's Wayback snapshots for
 * the capture where a string or regex starts (or stops) appearing.
 *
 * Semantics, stated plainly: the search compares the FIRST and LAST snapshot
 * in range. If the pattern's presence differs between them, it narrows to one
 * adjacent pair (before, after) where it flips. Presence can flip more than
 * once; this finds ONE boundary, not every change. If both ends agree, it
 * reports "no change between endpoints" — which does not prove the pattern
 * never flipped in between.
 *
 * It is bounded and resumable. Each probe is one snapshot fetch, and the
 * Worker has a 25s budget behind a 15 requests/minute limiter, so a call
 * makes at most `maxProbes` fetches and returns a `resume` token
 * (lo/hi timestamps plus which side matches) that the next call continues from.
 *
 * Snapshots are listed with collapse=digest (identical content probed once)
 * and statuscode:200, and probed with the id_ modifier so the Wayback toolbar
 * can never be what matched.
 */

import * as z from "zod";
import { CdxResponse } from "../schemas.ts";
import { HttpError } from "../utils/http.ts";
import { HttpUrl, Timestamp } from "../utils/validation.ts";
import type { ToolContext } from "./context.ts";

const MAX_PATTERN_LENGTH = 500;
/** Literal patterns scan this many characters per snapshot. */
const MAX_SCAN_BYTES = 2_000_000;
/**
 * A caller's regex scans far less: a JS regex cannot be interrupted, so the
 * bound on input size is what bounds a pathological pattern's CPU.
 */
const MAX_REGEX_SCAN_BYTES = 256_000;
/** Nested quantifiers like (a+)+ or (\w*)* are the classic catastrophic shape. */
const NESTED_QUANTIFIER =
    /\((?:[^()\\]|\\.)*[+*}](?:[^()\\]|\\.)*\)\s*(?:[+*]|\{\d)/;

export const FindChangeTimestamp = z.object({
    url: HttpUrl.meta({ description: "The URL whose snapshots to search" }),
    // Trimmed (repo lint rule). To match leading/trailing spaces, use isRegex and "[ ]".
    pattern: z.string().trim().min(1).max(MAX_PATTERN_LENGTH).meta({
        description:
            "Text (or regex when isRegex is true) to look for in each snapshot. Surrounding spaces are trimmed; to match them, set isRegex and write [ ]",
    }),
    isRegex: z.boolean().optional().meta({
        description:
            "Treat pattern as a JavaScript regular expression (case-sensitive unless ignoreCase)",
    }),
    ignoreCase: z
        .boolean()
        .optional()
        .meta({ description: "Case-insensitive match" }),
    from: Timestamp.optional().meta({
        description: "Earliest snapshot to consider (YYYYMMDDhhmmss)",
    }),
    to: Timestamp.optional().meta({
        description: "Latest snapshot to consider (YYYYMMDDhhmmss)",
    }),
    maxProbes: z.int().min(2).max(12).optional().meta({
        description:
            "Snapshot fetches allowed in this call (default 6). Continue with the returned resume token.",
    }),
    resume: z
        .object({
            lo: Timestamp,
            hi: Timestamp,
            loMatches: z.boolean(),
        })
        .optional()
        .meta({
            description:
                "Resume token from a previous call; continues the search where it stopped",
        }),
});
export type FindChangeTimestamp = z.output<typeof FindChangeTimestamp>;

export interface FindChangeResult {
    success: boolean;
    message: string;
    /** True when the boundary is an adjacent pair, or no change was found. */
    done?: boolean;
    snapshotCount?: number;
    probesUsed?: number;
    /** Last snapshot on the "before" side and first on the "after" side. */
    before?: { timestamp: string; matches: boolean; url: string };
    after?: { timestamp: string; matches: boolean; url: string };
    direction?: "appeared" | "disappeared" | "none";
    resume?: { lo: string; hi: string; loMatches: boolean };
}

function snapshotUrl(timestamp: string, url: string): string {
    return `https://web.archive.org/web/${timestamp}id_/${url}`;
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildMatcher(input: FindChangeTimestamp): (body: string) => boolean {
    const flags = input.ignoreCase === true ? "i" : "";
    const source =
        input.isRegex === true ? input.pattern : escapeRegExp(input.pattern);
    if (input.isRegex === true && NESTED_QUANTIFIER.test(source)) {
        throw new Error(
            "nested quantifiers (like (a+)+) can run for minutes on archived pages; rewrite the pattern without them"
        );
    }
    const re = new RegExp(source, flags); // throws on an invalid regex; caller reports it
    const cap = input.isRegex === true ? MAX_REGEX_SCAN_BYTES : MAX_SCAN_BYTES;
    return (body) => re.test(body.length > cap ? body.slice(0, cap) : body);
}

async function listSnapshots(
    input: FindChangeTimestamp,
    ctx: ToolContext
): Promise<string[]> {
    const cdx = new URL("https://web.archive.org/cdx/search/cdx");
    cdx.searchParams.set("url", input.url);
    cdx.searchParams.set("output", "json");
    cdx.searchParams.set("fl", "timestamp");
    cdx.searchParams.set("filter", "statuscode:200");
    cdx.searchParams.set("collapse", "digest");
    if (input.from !== undefined) cdx.searchParams.set("from", input.from);
    if (input.to !== undefined) cdx.searchParams.set("to", input.to);

    const rows = await ctx.fetchJSON(cdx.toString(), CdxResponse);
    // First row is the header.
    return rows
        .slice(1)
        .map((r) => r[0] ?? "")
        .filter((t) => /^\d{14}$/.test(t))
        .sort();
}

export async function findChangeTimestamp(
    input: FindChangeTimestamp,
    ctx: ToolContext
): Promise<FindChangeResult> {
    let matcher: (body: string) => boolean;
    try {
        matcher = buildMatcher(input);
    } catch (error) {
        return {
            success: false,
            message: `Invalid pattern: ${error instanceof Error ? error.message : String(error)}`,
        };
    }

    let budget = input.maxProbes ?? 6;
    let probesUsed = 0;
    const probe = async (timestamp: string): Promise<boolean> => {
        budget -= 1;
        probesUsed += 1;
        const res = await ctx.fetch(snapshotUrl(timestamp, input.url));
        return matcher(await res.text());
    };

    // The last established bracket, so an error mid-search still hands back a token.
    let bracket: { lo: string; hi: string; loMatches: boolean } | undefined;
    try {
        const snapshots = await listSnapshots(input, ctx);
        if (snapshots.length === 0) {
            return {
                success: false,
                message: `No 200-status snapshots found for ${input.url} in range`,
            };
        }

        let lo: number;
        let hi: number;
        let loMatches: boolean;

        if (input.resume !== undefined) {
            lo = snapshots.indexOf(input.resume.lo);
            hi = snapshots.indexOf(input.resume.hi);
            if (lo < 0 || hi < 0 || lo >= hi) {
                return {
                    success: false,
                    message:
                        "Resume token does not match the current snapshot list (the range or the index changed). Start a new search.",
                };
            }
            loMatches = input.resume.loMatches;
        } else {
            lo = 0;
            hi = snapshots.length - 1;
            const first = snapshots[lo] ?? "";
            loMatches = await probe(first);
            if (hi === lo) {
                return {
                    success: true,
                    done: true,
                    direction: "none",
                    snapshotCount: 1,
                    probesUsed,
                    message: `Only one snapshot (${first}); pattern ${loMatches ? "present" : "absent"}. Nothing to compare.`,
                };
            }
            const last = snapshots[hi] ?? "";
            const hiMatches = await probe(last);
            if (hiMatches === loMatches) {
                return {
                    success: true,
                    done: true,
                    direction: "none",
                    snapshotCount: snapshots.length,
                    probesUsed,
                    message:
                        `Pattern is ${loMatches ? "present" : "absent"} in both the first (${first}) and last (${last}) snapshot. ` +
                        "No change between the endpoints; it may still have flipped and flipped back in between.",
                };
            }
        }

        // Invariant: snapshots[lo] has loMatches, snapshots[hi] has !loMatches.
        bracket = {
            lo: snapshots[lo] ?? "",
            hi: snapshots[hi] ?? "",
            loMatches,
        };
        while (hi - lo > 1 && budget > 0) {
            const mid = lo + Math.floor((hi - lo) / 2);
            if ((await probe(snapshots[mid] ?? "")) === loMatches) {
                lo = mid;
            } else {
                hi = mid;
            }
            bracket = {
                lo: snapshots[lo] ?? "",
                hi: snapshots[hi] ?? "",
                loMatches,
            };
        }

        if (hi - lo > 1) {
            return partial(
                snapshots,
                lo,
                hi,
                loMatches,
                probesUsed,
                input.url,
                `Narrowed to ${String(hi - lo + 1)} snapshots.`
            );
        }

        const before = snapshots[lo] ?? "";
        const after = snapshots[hi] ?? "";
        const direction = loMatches ? "disappeared" : "appeared";
        return {
            success: true,
            done: true,
            direction,
            snapshotCount: snapshots.length,
            probesUsed,
            before: {
                timestamp: before,
                matches: loMatches,
                url: snapshotUrl(before, input.url),
            },
            after: {
                timestamp: after,
                matches: !loMatches,
                url: snapshotUrl(after, input.url),
            },
            message: `Pattern ${direction} between ${before} and ${after}.`,
        };
    } catch (error) {
        const detail =
            error instanceof HttpError && error.status === 429
                ? "Rate limited by the Wayback Machine."
                : error instanceof Error
                  ? error.message
                  : "Unknown error";
        if (bracket === undefined) {
            return {
                success: false,
                probesUsed,
                message: `Search failed: ${detail}`,
            };
        }
        return {
            success: false,
            done: false,
            probesUsed,
            resume: bracket,
            message: `Search failed: ${detail} Progress is kept: retry later with the resume token (boundary is between ${bracket.lo} and ${bracket.hi}).`,
        };
    }
}

function partial(
    snapshots: string[],
    lo: number,
    hi: number,
    loMatches: boolean,
    probesUsed: number,
    url: string,
    note: string
): FindChangeResult {
    const loTs = snapshots[lo] ?? "";
    const hiTs = snapshots[hi] ?? "";
    return {
        success: true,
        done: false,
        snapshotCount: snapshots.length,
        probesUsed,
        before: {
            timestamp: loTs,
            matches: loMatches,
            url: snapshotUrl(loTs, url),
        },
        after: {
            timestamp: hiTs,
            matches: !loMatches,
            url: snapshotUrl(hiTs, url),
        },
        resume: { lo: loTs, hi: hiTs, loMatches },
        message: `${note} Boundary is between ${loTs} and ${hiTs}. Call again with this resume token to continue.`,
    };
}
