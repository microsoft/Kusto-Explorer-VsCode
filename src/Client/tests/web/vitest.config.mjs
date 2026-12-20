// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: { include: ['tests/web/**/*.test.mjs'] },
});
