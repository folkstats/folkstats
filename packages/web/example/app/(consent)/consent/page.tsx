import Link from "next/link";
import { Buttons } from "../buttons";

export default function Consent() {
	return (
		<main>
			<h1 id="consent">Consent</h1>
			<Buttons />
			<Link id="to-next" href="/consent/next">
				Next
			</Link>
		</main>
	);
}
