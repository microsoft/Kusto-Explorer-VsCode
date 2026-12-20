// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { LanguageDocument, LanguageService, StartOptions } from '@kusto/language-service-wasm/service';
import type { CancellationToken, Disposable } from 'vscode';
import type { DatabaseInfo } from '../../features/server';

export interface Snapshot {
    uri: string;
    version: number;
    database: DatabaseInfo;
    text(): string;
    current(): boolean;
}

const startupMs = 15000;
const operationMs = 5000;

/** Leaving a provider call does not cancel a shared startup or abandon a sent mutation. */
export async function waitForCaller<T>(token: CancellationToken | undefined,
    run: (active: () => boolean) => Promise<T>): Promise<T | undefined> {
    if (token?.isCancellationRequested) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let listener: Disposable | undefined;
    const cancelled = new Promise<undefined>((resolve, reject) => {
        timer = setTimeout(() => {
            active = false;
            reject(new Error('Kusto language request timed out.'));
        }, 20000);
        listener = token?.onCancellationRequested(() => {
            active = false;
            resolve(undefined);
        });
    });
    try {
        return await Promise.race([run(() => active), cancelled]);
    } finally {
        active = false;
        clearTimeout(timer);
        listener?.dispose();
    }
}

/** Protocol 1.0 has one schema per worker. Serialize binding, synchronization
 * and the associated read as a unit, including across different editors. */
export class WebLanguageManager {
    private tail = Promise.resolve();
    private readonly lifetime = new AbortController();
    private service: LanguageService | undefined;
    private database: DatabaseInfo | undefined;
    private readonly documents = new Map<string, LanguageDocument>();
    private paused = false;

    constructor(private readonly start: (options: StartOptions) => Promise<LanguageService>) {}

    read<T>(snapshot: Snapshot, query: (doc: LanguageDocument, timeoutMs: number) => Promise<T>): Promise<T | undefined> {
        return this.enqueue(async () => {
            if (this.paused || !snapshot.current()) return;
            try {
                return await this.execute(snapshot, query);
            } catch (error) {
                if (!this.failed(error)) throw error;
                this.retire();
                if (this.lifetime.signal.aborted || !snapshot.current()) return;
                // One replacement under a single budget. A failed replay must not
                // turn every keystroke into another worker startup.
                try {
                    return await this.execute(snapshot, query, performance.now() + startupMs);
                } catch (retryError) {
                    this.retire();
                    this.paused = true;
                    throw retryError;
                }
            }
        });
    }

    resume(): void {
        this.paused = false;
    }

    close(uri: string): Promise<void> {
        return this.enqueue(async () => {
            const doc = this.documents.get(uri);
            this.documents.delete(uri);
            try {
                await doc?.close({ timeoutMs: operationMs });
            } catch (error) {
                this.retire();
                throw error;
            }
        });
    }

    dispose(): void {
        this.lifetime.abort();
        this.retire();
    }

    private enqueue<T>(operation: () => Promise<T>): Promise<T> {
        const result = this.tail.then(operation);
        // Keep unrelated editors usable after a rejected schema or read.
        this.tail = result.then(() => {}, () => {});
        return result;
    }

    private failed(error: unknown): boolean {
        return this.service?.state !== 'ready' || (error instanceof Error && 'code' in error &&
            (error.code === 'timeout' || error.code === 'operation-failed'));
    }

    private retire(): void {
        this.documents.clear();
        this.database = undefined;
        void this.service?.terminate();
        this.service = undefined;
    }

    private async execute<T>(snapshot: Snapshot, query: (doc: LanguageDocument, timeoutMs: number) => Promise<T>,
        deadline = Infinity): Promise<T | undefined> {
        const { signal } = this.lifetime;
        const remaining = (limit = operationMs) => {
            const left = deadline - performance.now();
            if (left <= 0) throw new Error('Kusto worker recovery timed out.');
            return Math.min(left, limit);
        };
        if (signal.aborted) return;
        const service = this.service ?? await this.start({ signal, startTimeoutMs: remaining(startupMs) });
        if (signal.aborted) {
            await service.terminate();
            return;
        }
        this.service = service;
        if (!snapshot.current()) return;
        const { database, uri, version } = snapshot;
        if (this.database !== database) {
            if (!database.tables) throw new Error('Kusto database schema is unavailable.');
            const tables = database.tables.map(table => ({
                name: table.name,
                columns: (table.columns ?? []).map(({ name, type }) => ({ name, type })),
            }));
            await service.setSchema({ name: database.name, tables }, { timeoutMs: remaining() });
            if (signal.aborted) return;
            this.database = database;
        }
        if (!snapshot.current()) return;
        let doc = this.documents.get(uri);
        if (!doc) {
            doc = await service.openDocument(uri, snapshot.text(), { version, timeoutMs: remaining() });
            if (signal.aborted) return;
            this.documents.set(uri, doc);
        } else if (doc.version !== version) {
            await doc.update(snapshot.text(), { version, timeoutMs: remaining() });
        }
        if (signal.aborted || !snapshot.current()) return;
        const answer = await query(doc, remaining());
        remaining();
        return !signal.aborted && snapshot.current() ? answer : undefined;
    }
}
