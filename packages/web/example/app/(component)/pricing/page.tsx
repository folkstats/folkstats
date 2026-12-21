import Link from "next/link";

export default function Pricing() {
	return (
		<main>
			<h1 id="pricing">Pricing</h1>
			<Link id="to-plan" href="/pricing?plan=pro">
				Pro plan
			</Link>{" "}
			<Link id="to-home" href="/">
				Home
			</Link>
		</main>
	);
}
