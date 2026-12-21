import Link from "next/link";

export default function Home() {
	return (
		<main>
			<h1 id="home">Home</h1>
			<Link id="to-pricing" href="/pricing">
				Pricing
			</Link>{" "}
			<Link id="to-private" href="/private/area">
				Private
			</Link>
		</main>
	);
}
