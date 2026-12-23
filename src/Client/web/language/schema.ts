// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import type { SchemaDatabase, SchemaGraphModel, SchemaTable, SetGlobalsParams } from '@kusto/language-service-wasm/protocol';
import type { DatabaseGraphModelInfo, DatabaseInfo, DatabaseTableInfo } from '../../features/server';

export interface WebSchema {
    domain: string;
    serverKind: string | undefined;
    clusters: { name: string; databases: readonly DatabaseInfo[] }[];
}

export interface SemanticBinding {
    schema: WebSchema;
    cluster: string | null;
    database: DatabaseInfo | null;
}

// ConnectionManager replaces individual database entries in place on refresh.
// Compare the captured entries, not the identity of the containing array.
export function sameSchema(left: WebSchema, right: WebSchema): boolean {
    return left.domain === right.domain && left.serverKind === right.serverKind
        && left.clusters.length === right.clusters.length && left.clusters.every((cluster, index) => {
            const other = right.clusters[index];
            return other?.name === cluster.name && other.databases.length === cluster.databases.length
                && cluster.databases.every((database, i) => database === other.databases[i]);
        });
}

function table({ name, columns, description }: DatabaseTableInfo): SchemaTable {
    if (!columns) throw new Error(`Missing columns for '${name}'.`);
    return { name, columns, description: description ?? null };
}

function graph({ name, model, snapshots }: DatabaseGraphModelInfo): SchemaGraphModel {
    const result: SchemaGraphModel = { name, snapshots: snapshots ?? [] };
    if (!model) return result;
    let value: unknown;
    try {
        value = JSON.parse(model);
    } catch (error) {
        if (error instanceof SyntaxError) throw new Error(`Invalid graph model JSON for '${name}'.`);
        throw error;
    }
    if (!value || typeof value !== 'object') throw new Error(`Invalid graph model '${name}'.`);
    if (!('Definition' in value)) return result;
    const definition = value.Definition;
    if (!definition || typeof definition !== 'object' || !('Steps' in definition) || !Array.isArray(definition.Steps)) {
        throw new Error(`Invalid graph definition for '${name}'.`);
    }
    const edges: string[] = [];
    const nodes: string[] = [];
    const steps: unknown[] = definition.Steps;
    for (const step of steps) {
        if (!step || typeof step !== 'object' || !('Query' in step) || typeof step.Query !== 'string'
            || !('Kind' in step) || (step.Kind !== 'AddEdges' && step.Kind !== 'AddNodes')) {
            throw new Error(`Unsupported graph step for '${name}'.`);
        }
        (step.Kind === 'AddEdges' ? edges : nodes).push(step.Query);
    }
    return { ...result, edges, nodes };
}

function databaseSchema(info: DatabaseInfo, loaded: boolean): SchemaDatabase {
    const identity = { name: info.name, alternateName: info.alternateName ?? null };
    if (!loaded) return { ...identity, isOpen: true };
    if (!info.tables) throw new Error(`Missing schema for '${info.name}'.`);
    return {
        ...identity,
        tables: info.tables.map(table),
        externalTables: info.externalTables?.map(table) ?? [],
        materializedViews: info.materializedViews?.map(view => ({ ...table(view), query: view.query })) ?? [],
        storedQueryResults: info.storedQueryResults?.map(table) ?? [],
        functions: info.functions?.map(({ name, parameters, body, description }) => ({
            name, parameters: parameters ?? null, body: body ?? null, description: description ?? null,
        })) ?? [],
        entityGroups: info.entityGroups?.map(({ name, entities, description }) => ({
            name, members: entities ?? [], description: description ?? null,
        })) ?? [],
        graphModels: info.graphModels?.map(graph) ?? [],
    };
}

export function globalsFor(schema: WebSchema, loaded: ReadonlySet<DatabaseInfo>): SetGlobalsParams {
    const { domain, serverKind } = schema;
    if (serverKind !== undefined && !['Engine', 'ClusterManager', 'DataManager'].includes(serverKind)) {
        throw new Error(`Unsupported Kusto server kind '${serverKind}'.`);
    }
    return {
        domain, serverKind: serverKind ?? null,
        clusters: schema.clusters.map(({ name, databases }) => ({
            name, isOpen: databases.length === 0,
            databases: databases.map(info => databaseSchema(info, loaded.has(info))),
        })),
    };
}
