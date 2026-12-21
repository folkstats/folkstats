/** Shared label for the report link and the in-page Search switch. */
export function CompareLabel() {
	return (
		<>
			<span
				aria-hidden="true"
				className="flex h-5 w-9 shrink-0 items-center rounded-full bg-muted-foreground p-0.5 group-aria-checked:bg-foreground"
			>
				<span className="size-4 rounded-full bg-background group-aria-checked:translate-x-4" />
			</span>
			Compare with previous period
		</>
	);
}
