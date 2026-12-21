import Link from "next/link";
import { OutboundLinks } from "../../outbound-links";
import { profiles } from "../../profiles";

export const dynamicParams = false;
export function generateStaticParams() {
	return [...profiles.keys(), "preview"].map((slug) => ({ slug }));
}

export default async function Profile({
	params,
}: {
	params: Promise<{ slug: string }>;
}) {
	const { slug } = await params;
	return (
		<main data-profile={slug}>
			<h1>{slug}</h1>
			<nav>
				{[...profiles.keys(), "preview"].map((name) => (
					<Link key={name} id={`to-${name}`} href={`/profiles/${name}`}>
						{name}{" "}
					</Link>
				))}
				<Link href={`/profiles/${slug}?tab=about`} id="query">
					About
				</Link>
			</nav>
			<OutboundLinks slug={slug} />
		</main>
	);
}
