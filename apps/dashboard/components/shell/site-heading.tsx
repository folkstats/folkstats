import { VisitorText } from "@/components/visitor-text";

/** Let even long domain names wrap. Keep the saved name available to assistive technology. */
export function SiteHeading({
	name,
	hostname,
	slug,
}: {
	name: string;
	hostname?: string;
	slug?: string;
}) {
	return (
		<h1 className="min-w-0 text-lg font-semibold tracking-tight">
			<VisitorText value={hostname || name || slug || ""} wrap />
			{hostname && hostname !== name ? (
				<bdi className="sr-only">{name}</bdi>
			) : null}
		</h1>
	);
}
