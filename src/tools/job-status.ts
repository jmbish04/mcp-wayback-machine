/**
 * get_save_status — read an asynchronous save job (contract: src/contracts/spn2.ts).
 *
 * save_url returns { jobId, status: "pending", pollAfterSeconds } at once;
 * this tool answers with the job's SaveJobView. Polling sooner than
 * pollAfterSeconds returns the same answer and spends nothing upstream.
 */

import * as z from "zod";
import type {
    ArchiveCredentials,
    SaveJobService,
    SaveJobView,
} from "../contracts/spn2.ts";

export const GetSaveStatus = z.object({
    jobId: z.uuid().meta({ description: "Job ID returned by save_url" }),
});
export type GetSaveStatus = z.output<typeof GetSaveStatus>;

export interface SaveStatusResult {
    success: boolean;
    message: string;
    view?: SaveJobView;
}

export async function getSaveStatus(
    input: GetSaveStatus,
    service: SaveJobService,
    credentials?: ArchiveCredentials
): Promise<SaveStatusResult> {
    let view: SaveJobView | undefined;
    try {
        view = await service.status(input.jobId, credentials);
    } catch (error) {
        return {
            success: false,
            message: `Failed to read job ${input.jobId}: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
    if (view === undefined) {
        return {
            success: false,
            message: `Unknown job ${input.jobId}. Jobs are kept for 7 days after creation.`,
        };
    }
    switch (view.status) {
        case "pending":
            return {
                success: true,
                view,
                message: `Capture of ${view.url} is still in progress. Poll again in ${String(view.pollAfterSeconds)} seconds.`,
            };
        case "done":
            return {
                success: true,
                view,
                message: `Capture complete: ${view.archivedUrl}${view.timestamp !== undefined ? `\nTimestamp: ${view.timestamp}` : ""}`,
            };
        case "failed":
            return {
                success: false,
                view,
                message: `Capture of ${view.url} failed (${view.errorCode}): ${view.message}`,
            };
    }
}
