// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { LanguageDocument, LanguageService, StartOptions } from '@kusto/language-service-wasm/service';
import type { CancellationToken, Disposable } from 'vscode';
import type { DatabaseInfo } from '../../features/server';
import { globalsFor, sameSchema, type SemanticBinding, type WebSchema } from './schema';

export type SemanticOperation = 'getCompletions' | 'getDiagnostics' | 'getClassifications' | 'getQuickInfo';

export type Snapshot = {
    uri: string;
    version: number;
    text(): string;
    current(): boolean;
} & ({ operation: 'getOutlines' } | (SemanticBinding & { operation: SemanticOperation }));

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

/** Serialize global changes, document binding and reads on the shared worker. */
export class WebLanguageManager {
    private tail = Promise.resolve();
    private readonly lifetime = new AbortController();
    private service: LanguageService | undefined;
    private schema: WebSchema | undefined;
    private loaded = new Set<DatabaseInfo>();
    private readonly contexts = new Map<string, { cluster: string | null; database: string | null }>();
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
            this.contexts.delete(uri);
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
        this.loaded.clear();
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
        this.contexts.clear();
        this.schema = undefined;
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
        const { uri, version, operation } = snapshot;
        if (!service.handshake.capabilities.includes(operation)) {
            throw new Error(`Kusto worker does not support ${operation}.`);
        }
        if (operation !== 'getOutlines') {
            const { cluster, database, schema } = snapshot;
            for (const capability of ['setGlobals', 'setDocumentContext']) {
                if (!service.handshake.capabilities.includes(capability)) {
                    throw new Error(`Kusto worker does not support ${capability}.`);
                }
            }
            const selected = schema.clusters.find(c => c.name === cluster);
            if ((cluster !== null && !selected) || (database && !selected?.databases.includes(database))) {
                throw new Error('Selected database is not in the current schema.');
            }
            if (!this.schema || !sameSchema(this.schema, schema) || (database && !this.loaded.has(database))) {
                // Promote a selected database only after the whole replacement succeeds.
                // An unselected or refused database must not poison other documents.
                const loaded = new Set(schema.clusters.flatMap(c => c.databases.filter(db => this.loaded.has(db))));
                if (database) loaded.add(database);
                await service.setGlobals(globalsFor(schema, loaded), { timeoutMs: remaining() });
                if (signal.aborted) return;
                this.schema = schema;
                this.loaded = loaded;
            }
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
        if (operation !== 'getOutlines') {
            const { cluster } = snapshot;
            const database = snapshot.database?.name ?? null;
            const context = this.contexts.get(uri);
            if (!context || context.cluster !== cluster || context.database !== database) {
                await doc.setContext(cluster, database, { timeoutMs: remaining() });
                if (signal.aborted) return;
                this.contexts.set(uri, { cluster, database });
                if (!snapshot.current()) return;
            }
        }
        const answer = await query(doc, remaining());
        remaining();
        return !signal.aborted && snapshot.current() ? answer : undefined;
    }
}
