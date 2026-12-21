import Link from "next/link";
import { notFound } from "next/navigation";

export default async function Page({
	params,
}: {
	params: Promise<{ path: string[] }>;
}) {
	const path = (await params).path.join("/");
	const name = new Map([
		["start", "Start"],
		["finish", "Finish"],
		["private/area", "Private"],
		["text", "Plain text"],
	]).get(path);
	if (!name) notFound();
	return (
		<main>
			<h1>{name}</h1>
			<Link id="private" href="/private/area">
				Private
			</Link>{" "}
			<Link id="finish" href="/finish">
				Finish
			</Link>
		</main>
	);
}
