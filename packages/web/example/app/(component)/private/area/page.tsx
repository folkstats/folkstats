import Link from "next/link";

export default function Private() {
	return (
		<main>
			<h1 id="private">Private</h1>
			<Link id="to-home" href="/">
				Home
			</Link>
		</main>
	);
}
