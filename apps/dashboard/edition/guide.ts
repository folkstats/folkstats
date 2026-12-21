export const setupGuide = {
	readOnly: false,
	commands: (_id: string, slug: string) => [
		`node "$FOLKSTATS_CLI" pull --site ${slug}`,
		'node "$FOLKSTATS_CLI" validate',
		'node "$FOLKSTATS_CLI" plan --json',
	],
	prompt: (_about: string, _access: string, prompt: string) => prompt,
	cli: "Run in an empty private directory. Review the plan before moving any files. This checks configuration only.",
	tag: (origin: string) =>
		`Put this tag once in the page head. Check that the browser can reach ${origin} and the page allows scripts and connections there.`,
};
