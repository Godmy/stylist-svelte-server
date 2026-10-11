import { json, type RequestEvent } from '@sveltejs/kit';
import { dev } from '$app/environment';
import { CONTENT_PREVIEW_MAX_FILE_SIZE } from '$stylist/server/const/value/content-preview-max-file-size';
import manifest from '$stylist/domain/data/json/domain-page-manifest/index.json';
import { resolveComponentDescriptor } from '$stylist/domain/function/resolve/component-descriptor';
import type { TypeDomainComponentProjection } from '$stylist/domain/type/object/domain-component-projection';
import type { TypeDomainTree } from '$stylist/domain/type/object/domain-tree';

type TypeDomainPageData = {
	tree: TypeDomainTree;
};

const LIB_SOURCE_MOUNT_PATH = '/generated/lib-source';

function normalizeRelativeLibPath(inputPath: string): string | null {
	const segments = inputPath
		.replace(/\\/g, '/')
		.split('/')
		.filter((segment) => segment.length > 0);

	if (segments.some((segment) => segment === '..' || segment === '.')) {
		return null;
	}

	return segments.length > 0 ? segments.join('/') : null;
}

function toLibSourceAssetUrl(relativeLibPath: string): string {
	const encodedSegments = relativeLibPath.split('/').map(encodeURIComponent);
	return `${LIB_SOURCE_MOUNT_PATH}/${encodedSegments.join('/')}`;
}

export class DomainManager {
	static async getContentFileResponse(event: RequestEvent): Promise<Response> {
		const requestedPath = event.url.searchParams.get('path');

		if (!requestedPath) {
			return json({ error: 'Missing "path" query parameter.' }, { status: 400 });
		}

		const relativeLibPath = normalizeRelativeLibPath(requestedPath);

		if (!relativeLibPath) {
			return json({ error: 'Path is outside src/lib.' }, { status: 400 });
		}

		const content = await this.readLibTextFile(event, relativeLibPath);

		if (content === null) {
			return json({ error: 'File not found.' }, { status: 404 });
		}

		if (new TextEncoder().encode(content).length > CONTENT_PREVIEW_MAX_FILE_SIZE) {
			return json({ error: 'File is too large to preview.' }, { status: 413 });
		}

		return json({ content });
	}

	static async getDomainComponentProjectionResponse(event: RequestEvent): Promise<Response> {
		const entityPath = event.url.searchParams.get('entityPath');

		if (!entityPath) {
			return json({ error: 'Missing entityPath.' }, { status: 400 });
		}

		const descriptor = resolveComponentDescriptor(this.getDomainPageData().tree, entityPath);

		if (!descriptor) {
			return json({ error: 'Descriptor not found.' }, { status: 404 });
		}

		const readJsonFiles = async (paths: string[] = []): Promise<unknown[]> => {
			const values = await Promise.all(
				paths.map((filePath) => this.readLibJsonFile(event, filePath))
			);
			return values.filter((value): value is unknown => value !== null);
		};

		const [recipeJson, enumJson, mapJson, stateJson, controlJson, contractFiles] =
			await Promise.all([
				readJsonFiles(descriptor.interfaceRecipeJsonPaths),
				readJsonFiles(descriptor.constEnumJsonPaths),
				readJsonFiles(descriptor.constMapJsonPaths),
				readJsonFiles(descriptor.functionStateJsonPaths),
				readJsonFiles(descriptor.controlDefinitionJsonPaths),
				Promise.all(
					(descriptor.contractPaths ?? []).map(async (filePath) => ({
						path: filePath,
						content: await this.readLibTextFile(event, filePath)
					}))
				)
			]);

		const projection: TypeDomainComponentProjection = {
			entityPath: descriptor.entityPath,
			architecture: {
				componentModulePath: descriptor.componentModulePath ?? null,
				recipeTypePath: descriptor.recipeTypePath ?? null,
				stateFunctionPath: descriptor.stateFunctionPath ?? null,
				contractPaths: descriptor.contractPaths ?? []
			},
			information: { recipeJson, enumJson, mapJson },
			interaction: {
				stateJson,
				storyModulePath: descriptor.storyModulePath ?? null,
				hasStatePipeline: descriptor.hasStatePipeline
			},
			controls: { controlJson },
			contracts: { files: contractFiles }
		};

		return json(projection);
	}

	static getDomainPageData(): TypeDomainPageData {
		return { tree: manifest.tree as TypeDomainTree };
	}

	private static async readLibJsonFile(
		event: RequestEvent,
		filePath: string
	): Promise<unknown | null> {
		const text = await this.readLibTextFile(event, filePath);

		if (text === null) {
			return null;
		}

		try {
			return JSON.parse(text);
		} catch {
			return null;
		}
	}

	private static async readLibTextFile(
		event: RequestEvent,
		filePath: string
	): Promise<string | null> {
		const relativeLibPath = normalizeRelativeLibPath(filePath);

		if (!relativeLibPath) {
			return null;
		}

		if (dev) {
			// Dev reads the physical owner of the domain, so new files show up without
			// rebuilding the /generated/lib-source mirror or restarting the server.
			// `dev` is false in builds, so this block and its node: imports are dropped.
			const [{ readFile }, { join, relative }, { cwd }, { pathToFileURL }] = await Promise.all([
				import('node:fs/promises'),
				import('node:path'),
				import('node:process'),
				import('node:url')
			]);
			const root = cwd();
			const { moduleSources, SERVER_DOMAINS } = await import(
				/* @vite-ignore */ pathToFileURL(join(root, 'scripts/prepare-module-sources.mjs')).href
			);
			const [domain, ...rest] = relativeLibPath.split('/');
			// Same boundary as the mirror: no server code, no hidden files such as .git.
			if (SERVER_DOMAINS.includes(domain) || rest.some((segment) => segment.startsWith('.')))
				return null;
			const owners: Record<string, string> = moduleSources(root, { modules: 'all', exclude: '' });
			const base = owners[domain] ?? join(root, 'src/lib', domain);
			const file = join(base, ...rest);
			if (relative(base, file).startsWith('..')) return null;
			try {
				return await readFile(file, 'utf8');
			} catch {
				return null;
			}
		}

		const assetUrl = new URL(toLibSourceAssetUrl(relativeLibPath), event.url.origin);

		try {
			// On Cloudflare, static assets live outside SvelteKit's own routing, so
			// event.fetch() (which short-circuits same-origin requests internally)
			// never reaches them — the Assets binding must be called directly.
			const response = event.platform?.env?.ASSETS
				? await event.platform.env.ASSETS.fetch(assetUrl)
				: await event.fetch(assetUrl);
			return response.ok ? await response.text() : null;
		} catch {
			return null;
		}
	}
}
