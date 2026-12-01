/**
 * ResultByteStore on a local filesystem (contract: src/contracts/requests.ts).
 *
 * This is the store the LXC service runs, and what the Node CLI uses when it
 * logs directly. Paths are built from ids only, never from a URL:
 *
 *   {root}/{requestId[0..2]}/{requestId}/{ordinal}-{uuid}.bin
 *
 * Every write is temp file -> fsync -> rename -> fsync(dir), so a returned
 * diskLocation always names a complete file. A path that resolves outside the
 * root is refused on read and delete (contract section 1, rule 6).
 */

import { createHash, randomUUID } from "node:crypto";
import {
    mkdir,
    open,
    readdir,
    readFile,
    rename,
    rm,
    stat,
    unlink,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type {
    ResultByteStore,
    ResultPayload,
} from "../../contracts/requests.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function sha256Hex(bytes: Uint8Array): string {
    return createHash("sha256").update(bytes).digest("hex");
}

export class DiskResultByteStore implements ResultByteStore {
    readonly root: string;

    constructor(root: string) {
        if (!isAbsolute(root)) {
            throw new Error(`Storage root must be absolute: ${root}`);
        }
        this.root = resolve(root);
    }

    /** Path for a result. Exported for the docling copy, which sits beside it. */
    pathFor(requestId: string, name: string): string {
        if (!UUID.test(requestId)) {
            throw new Error(`Invalid request id: ${requestId}`);
        }
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(name) || name.startsWith(".")) {
            throw new Error(`Invalid file name: ${name}`);
        }
        return join(this.root, requestId.slice(0, 2), requestId, name);
    }

    /** Resolve and confirm a stored location lies under the root. */
    private contained(location: string): string {
        const resolved = resolve(location);
        if (!isAbsolute(location) || !resolved.startsWith(this.root + sep)) {
            throw new Error(
                `Location is outside the storage root: ${location}`
            );
        }
        return resolved;
    }

    async writeAtomic(path: string, body: Uint8Array): Promise<void> {
        const dir = dirname(path);
        await mkdir(dir, { recursive: true, mode: 0o750 });
        const tmp = join(dir, `.tmp-${randomUUID()}`);
        const fh = await open(tmp, "wx", 0o640);
        try {
            await fh.writeFile(body);
            await fh.sync();
        } finally {
            await fh.close();
        }
        try {
            await rename(tmp, path);
        } catch (error) {
            await unlink(tmp).catch(() => undefined);
            throw error;
        }
        const dh = await open(dir, "r");
        try {
            await dh.sync();
        } finally {
            await dh.close();
        }
    }

    async put(
        requestId: string,
        ordinal: number,
        payload: ResultPayload
    ): Promise<{
        readonly diskLocation: string;
        readonly byteSize: number;
        readonly sha256: string;
    }> {
        if (!Number.isInteger(ordinal) || ordinal < 0) {
            throw new Error(`Invalid ordinal: ${String(ordinal)}`);
        }
        // Unique per put: a second put for the same ordinal never overwrites the first.
        const path = this.pathFor(
            requestId,
            `${String(ordinal)}-${randomUUID()}.bin`
        );
        await this.writeAtomic(path, payload.body);
        return {
            diskLocation: path,
            byteSize: payload.body.byteLength,
            sha256: sha256Hex(payload.body),
        };
    }

    async get(diskLocation: string): Promise<Uint8Array | undefined> {
        const path = this.contained(diskLocation);
        try {
            return new Uint8Array(await readFile(path));
        } catch (error) {
            if (
                error instanceof Error &&
                "code" in error &&
                error.code === "ENOENT"
            )
                return undefined;
            throw error;
        }
    }

    /**
     * Files older than the cutoff, in path order, after `after`. Includes
     * leftover `.tmp-*` files from a crashed write. Page with `next`.
     */
    async listStale(
        olderThanHours: number,
        limit: number,
        after?: string
    ): Promise<{ locations: string[]; next: string | null }> {
        const cutoff = Date.now() - olderThanHours * 3_600_000;
        const all: string[] = [];
        const walk = async (dir: string): Promise<void> => {
            let entries;
            try {
                entries = await readdir(dir, { withFileTypes: true });
            } catch {
                return;
            }
            for (const e of entries) {
                const p = join(dir, e.name);
                if (e.isDirectory()) await walk(p);
                else if (
                    e.isFile() &&
                    (after === undefined || p > after) &&
                    (await stat(p)).mtimeMs < cutoff
                )
                    all.push(p);
            }
        };
        await walk(this.root);
        all.sort();
        const locations = all.slice(0, limit);
        return {
            locations,
            next: all.length > limit ? (locations.at(-1) ?? null) : null,
        };
    }

    async delete(diskLocation: string): Promise<void> {
        const path = this.contained(diskLocation);
        await rm(path, { force: true });
    }
}
