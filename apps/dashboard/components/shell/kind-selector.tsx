import Link from "next/link";
import {
	hrefWith,
	KIND_LABELS,
	KINDS,
	type Kind,
	withKinds,
} from "@/lib/query-state";

export function KindSelector({
	pathname,
	params,
	defaults = [],
	kinds,
}: {
	pathname: string;
	params: URLSearchParams;
	kinds: Kind[];
	defaults?: readonly Kind[] | undefined;
}) {
	const choices = [
		...KINDS.map((kind) => ({ label: KIND_LABELS[kind], value: [kind] })),
		{ label: "All traffic", value: [...KINDS] },
	];
	for (const value of [kinds, KINDS.filter((k) => defaults.includes(k))]) {
		if (
			!value.length ||
			choices.some((choice) => choice.value.join() === value.join())
		)
			continue;
		choices.unshift({
			label: value.map((k) => KIND_LABELS[k]).join(" + "),
			value,
		});
	}
	return (
		<fieldset
			aria-label="Traffic kinds"
			className="flex flex-wrap gap-1 text-xs"
		>
			{choices.map(({ label, value }) => (
				<Link
					key={label}
					prefetch={false}
					aria-current={value.join() === kinds.join() ? "true" : undefined}
					className="rounded-md border border-transparent px-2 py-1.5 font-medium text-muted-foreground hover:bg-muted aria-[current=true]:border-border aria-[current=true]:bg-muted aria-[current=true]:text-foreground"
					href={hrefWith(pathname, withKinds(params, value))}
				>
					{label}
				</Link>
			))}
		</fieldset>
	);
}
