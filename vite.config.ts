import { generateExtensions } from './scripts/extension-build.mjs';
import tailwindcss from '@tailwindcss/vite';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { readBuildInfo } from './scripts/build-info.mjs';

await generateExtensions();

export default defineConfig({
	resolve: {
		dedupe: ['svelte', 'zod', '@lucide/svelte']
	},
	define: { __SATURDAY_BUILD_INFO__: JSON.stringify(readBuildInfo()) },
	plugins: [
		tailwindcss(),
		sveltekit({
			compilerOptions: {
				// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
				runes: ({ filename }) =>
					filename.split(/[/\\]/).includes('node_modules') ? undefined : true
			},
			adapter: adapter()
		})
	]
});
