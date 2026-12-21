import type { ImportProps } from "@/components/search-panel";
export const managed = false;
export function DisconnectNote() {
	return (
		<>
			This removes local access. The site setting and stored reports remain. To
			remove results later, first save the connection ID privately with{" "}
			<code>search-console sync</code>. Use <code>search-console remove</code>{" "}
			separately.
		</>
	);
}
export function GrantNote(_props: { connected: boolean }) {
	return (
		<>
			Google requests read-only access to your Search Console properties and
			receives the callback address and data requests. This server checks for
			matches and saves access for offline imports only after you confirm.
			Revoke access separately at Google.
		</>
	);
}
export function ImportControls(_props: ImportProps) {
	return null;
}
