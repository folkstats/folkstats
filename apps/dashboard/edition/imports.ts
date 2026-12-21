import type { ImportActions, ImportClient } from "@/lib/api/server";

// A standalone client always requires the browser's own origin.
export function managedOrigin(_supplied?: string): string | undefined {
	return undefined;
}
export function composeImports(
	_client: ImportClient,
): ImportActions | undefined {
	return undefined;
}
