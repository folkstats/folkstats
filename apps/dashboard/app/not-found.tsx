import Link from "next/link";

/**
 * The page for an address with nothing behind it, an unknown site and the kit
 * page in production among them. It sits inside the shell, follows the stored
 * theme and has no inline style of its own.
 */
export default function NotFound() {
	return (
		<div className="space-y-3">
			<h1 className="text-lg font-semibold tracking-tight">Not found</h1>
			<p className="text-sm text-muted-foreground">
				There is nothing at this address.
			</p>
			<Link href="/" className="text-sm underline underline-offset-4">
				Go to all sites
			</Link>
		</div>
	);
}
