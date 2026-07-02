import { defineConfig } from 'tsup';

export default defineConfig({
  entry: { bin: 'src/bin.ts' },
  format: ['cjs'],
  platform: 'node',
  target: 'node18',
  // Bundle the workspace libs (@nippy/publish-sdk → api-client-fetch,
  // upload-rules) into the published artifact; real npm deps stay external.
  noExternal: [/^@nippy\//],
  banner: { js: '#!/usr/bin/env node' },
  clean: true,
  sourcemap: false,
  dts: false,
});
