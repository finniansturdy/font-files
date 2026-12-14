import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

// Each scope advances only after its exact published version is readable.
type PublishedPackages = Record<string, { static?: string; variable?: string }>;

async function verifiedUpdate(name: string, previous?: string) {
	const response = await fetch(`https://registry.npmjs.org/${name}/latest`, {
		signal: AbortSignal.timeout(30_000),
	});
	// New local packages need not have been published yet.
	if (response.status === 404) return;
	if (!response.ok) throw new Error(`npm returned ${response.status}`);
	const pkg = await response.json();
	const version = pkg.version;
	if (
		pkg.name !== name ||
		typeof version !== "string" ||
		!/^\d+\.\d+\.\d+$/.test(version)
	)
		throw new Error("Invalid npm package identity");
	if (previous === version) return;
	// Only the approved package tree can advance (or roll back) a v6 scope.
	if (
		Number.parseInt(version, 10) >= 6 ||
		(previous && Number.parseInt(previous, 10) >= 6)
	)
		throw new Error("V6 requires an approved release plan");

	const url = `https://cdn.jsdelivr.net/npm/${name}@${version}/package.json`;
	const cdn = await fetch(url, { signal: AbortSignal.timeout(30_000) });
	if (!cdn.ok) throw new Error(`${cdn.status}: ${url}`);
	const output = await cdn.json();
	if (output.name !== name || output.version !== version)
		throw new Error("Invalid CDN package identity");
	return version;
}

export async function reconcilePublished(
	packages: Map<string, string>,
	previous: PublishedPackages,
	pendingOnly = false,
) {
	// Failed checks leave the last verified version in place; this is not a rebuild.
	const published = { ...previous };
	const failures: string[] = [];
	// Workers share one iterator, limiting concurrent upstream checks to eight.
	const pending = packages.entries();
	async function worker() {
		for (const [name, versionOnDisk] of pending) {
			try {
				const [scope, id] = name.split("/");
				const kind = scope === "@fontsource-variable" ? "variable" : "static";
				const verified = previous[id]?.[kind];
				// A local version can skip a redundant check, never prove publication.
				if (pendingOnly && verified === versionOnDisk) continue;
				const version = await verifiedUpdate(name, verified);
				if (version) published[id] = { ...published[id], [kind]: version };
			} catch (error) {
				failures.push(`${name}: ${error instanceof Error ? error.message : error}`);
			}
		}
	}
	await Promise.all(Array.from({ length: 8 }, worker));
	return {
		published: Object.fromEntries(
			Object.entries(published)
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([id, versions]) => [
					id,
					{
						...(versions.static && { static: versions.static }),
						...(versions.variable && { variable: versions.variable }),
					},
				]),
		),
		failures: failures.sort(),
	};
}

async function main() {
	if (existsSync("metadata/artifacts"))
		throw new Error("V6 requires an approved release plan");
	const { values } = parseArgs({
		options: {
			out: { type: "string" },
			pending: { type: "boolean" },
		},
	});
	const config = JSON.parse(await readFile("font-publish.json", "utf8"));
	// A failed release may have uploaded a new family without committing its
	// v5 metadata. Leave it pending until search can read the same checkout.
	const catalog = JSON.parse(await readFile("metadata/fontsource.json", "utf8"));
	const packages = new Map<string, string>();
	for (const directory of config.packages as string[]) {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const pkg = JSON.parse(
				await readFile(join(directory, entry.name, "package.json"), "utf8"),
			);
			if (
				!pkg.name.startsWith("@fontsource/") &&
				!pkg.name.startsWith("@fontsource-variable/")
			)
				throw new Error(`Unexpected package scope: ${pkg.name}`);
			if (!Object.hasOwn(catalog, pkg.name.split("/")[1])) {
				console.warn(`Deferred ${pkg.name}: missing legacy catalog metadata`);
				continue;
			}
			packages.set(pkg.name, pkg.version);
		}
	}
	const previous: PublishedPackages = JSON.parse(
		await readFile("metadata/published.json", "utf8"),
	);
	if (!Object.keys(previous).length)
		throw new Error("Expected a nonempty publication baseline");
	const { published, failures } = await reconcilePublished(
		packages,
		previous,
		values.pending,
	);
	for (const failure of failures)
		console.warn(`Retained previous publication: ${failure}`);
	const output = values.out ?? join(tmpdir(), "fontsource-published.json");
	await writeFile(output, `${JSON.stringify(published, null, 2)}\n`);
	console.log(
		`${Object.keys(published).length} families written to ${output}; ${failures.length} checks deferred`,
	);
}

if (import.meta.main) await main();
