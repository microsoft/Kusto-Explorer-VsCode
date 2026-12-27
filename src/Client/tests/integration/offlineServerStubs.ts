// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Local stand-ins for the language-server calls that adding, editing and removing connections make.
 * The Connections Panel tests use fake clusters, so these calls must never reach the real server.
 */

const stubbedMethods = ['getServerKind', 'sendConnectionsUpdated'] as const;

export interface OfflineServerStubs {
    /** Connection strings passed to getServerKind, in call order. */
    readonly serverKindRequests: string[];
    /** Connection lists passed to sendConnectionsUpdated, in call order. */
    readonly publishedConnections: string[][];
    /** True when target's methods are these stubs. */
    isInstalledOn(target: object): boolean;
    /** Clears the recorded calls. */
    reset(): void;
    /** Puts back the original property descriptors. Safe to call more than once. */
    restore(): void;
}

/**
 * Replaces the server's methods with stubs that answer locally. If any replacement fails, the ones
 * already made are undone before the error is rethrown.
 */
export function installOfflineServerStubs(server: object): OfflineServerStubs {
    const serverKindRequests: string[] = [];
    const publishedConnections: string[][] = [];

    const stubs: Record<typeof stubbedMethods[number], (...args: never[]) => unknown> = {
        getServerKind: async (connection: string) => {
            serverKindRequests.push(connection);
            return { serverKind: 'Engine' };
        },
        sendConnectionsUpdated: (connections: string[]) => {
            publishedConnections.push([...connections]);
        },
    };

    // Saved before each replacement so restore() can undo exactly what was changed, including an
    // own property that existed before (as on a test double) or one that did not (as on a class).
    const saved: { name: string; descriptor: PropertyDescriptor | undefined }[] = [];

    const restore = () => {
        for (let entry = saved.pop(); entry; entry = saved.pop()) {
            if (entry.descriptor) {
                Object.defineProperty(server, entry.name, entry.descriptor);
            } else {
                Reflect.deleteProperty(server, entry.name);
            }
        }
    };

    try {
        for (const name of stubbedMethods) {
            const descriptor = Object.getOwnPropertyDescriptor(server, name);
            Object.defineProperty(server, name, { value: stubs[name], configurable: true, writable: true });
            saved.push({ name, descriptor });
        }
    } catch (error) {
        restore();
        throw error;
    }

    return {
        serverKindRequests,
        publishedConnections,
        isInstalledOn: target => stubbedMethods.every(name => (target as Record<string, unknown>)[name] === stubs[name]),
        reset: () => {
            serverKindRequests.length = 0;
            publishedConnections.length = 0;
        },
        restore,
    };
}
