import {build} from 'vite';
import {svelte} from '@sveltejs/vite-plugin-svelte';
import fs from 'node:fs';
const out=await build({configFile:false,plugins:[svelte()],logLevel:'error',build:{target:'es2022',write:false,assetsInlineLimit:8000000,rollupOptions:{input:'preview/main.js',output:{inlineDynamicImports:true}}}});
const code=out.output.find(f=>f.type==='chunk').code;
const css=out.output.find(f=>f.fileName.endsWith('.css')).source;
fs.writeFileSync(process.argv[2] || 'ZZZKR-7X.html','<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>ZZZKR · 7X Preview</title><style>'+css+'</style><body><script type="module">'+code.replaceAll('</script','<\\/script')+'</script></body>')
