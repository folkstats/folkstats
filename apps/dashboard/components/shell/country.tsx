import { COUNTRY_CREDIT, type FunnelResult } from "@/lib/api/server";

export function CountryCredit() {
	return (
		<a
			href={COUNTRY_CREDIT}
			rel="noreferrer"
			className="underline underline-offset-4"
		>
			IP Geolocation by DB-IP
		</a>
	);
}

export function Country({
	lookup,
}: {
	lookup: FunnelResult["country_lookup"];
}) {
	return (
		<p className="text-xs text-muted-foreground">
			{lookup?.status === "unconfigured"
				? "Country lookup is not configured. Older sessions keep their recorded country."
				: lookup?.status === "stale"
					? "The country file is out of date."
					: lookup?.status === "current"
						? "Countries are estimates."
						: "Country coverage is unavailable."}{" "}
			<CountryCredit />
		</p>
	);
}
