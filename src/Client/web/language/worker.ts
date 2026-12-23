// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { startLanguageService } from '@kusto/language-service-wasm/service';
import type { StartOptions } from '@kusto/language-service-wasm/service';

export function startWorker(moduleUrl: string, options: StartOptions) {
    return startLanguageService(sink => {
        // VS Code wraps nested workers as classic scripts. Import the exported module
        // from its absolute URL so its relative runtime assets still resolve.
        const source = `import(${JSON.stringify(moduleUrl)}).catch(error =>
            self.postMessage({ type: 'fatal', message: String(error) }));`;
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        let worker: Worker;
        try {
            worker = new Worker(url);
        } catch (error) {
            URL.revokeObjectURL(url);
            throw error;
        }
        worker.addEventListener('message', event => sink.message(event.data));
        worker.addEventListener('error', event => sink.failed(new Error(event.message || 'Kusto worker failed to load.')));
        worker.addEventListener('messageerror', () => sink.failed(new Error('Invalid Kusto worker message.')));
        return {
            post: json => worker.postMessage(json),
            terminate() {
                worker.terminate();
                URL.revokeObjectURL(url);
            },
        };
    }, options);
}
