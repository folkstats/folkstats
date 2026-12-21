import type { Funnel, FunnelInput } from "@/lib/api/server";

export const purposes = {
	signup: "Signup",
	activation: "Activation",
	purchase: "Purchase",
	engagement: "Engagement",
	custom: "Custom",
} satisfies Record<NonNullable<Funnel["purpose"]>, string>;

export type DraftFilter = {
	id: number;
	key: string;
	type: "string" | "number" | "boolean";
	value: string;
};
export type DraftStep = {
	id: number;
	kind: "event" | "path";
	value: string;
	filters: DraftFilter[];
};
export function newStep(
	id: number,
	kind: DraftStep["kind"] = "event",
): DraftStep {
	return { id, kind, value: "", filters: [] };
}
export function draftFor(definition?: Funnel) {
	const steps: DraftStep[] = definition?.steps.map((step, id) => ({
		id,
		kind: "event" in step ? "event" : "path",
		value: "event" in step ? step.event : step.path,
		filters: (step.filters ?? []).map(({ key, value }, id) => ({
			id,
			key,
			type:
				typeof value === "string"
					? "string"
					: typeof value === "number"
						? "number"
						: "boolean",
			value: String(value),
		})),
	})) ?? [newStep(0, "path"), newStep(1)];
	return {
		name: definition?.name ?? "",
		slug: definition?.slug,
		days: String(definition?.window_days ?? 7),
		purpose: definition?.purpose ?? "",
		steps,
	};
}
export function suggestSlug(name: string) {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.slice(0, 63)
		.replace(/^-|-$/g, "");
}

function publicValue(key: string, value: string, page: boolean) {
	if (key === "page_id") return /^p_[a-zA-Z0-9]{1,15}$/.test(value);
	if (page) return false;
	if (key === "link_id") return /^l_[a-zA-Z0-9]{1,15}$/.test(value);
	return key === "link_type" && (value === "primary" || value === "secondary");
}

// Keep the draft editable, including an unfinished number. Only submit
// typed equality filters. The server verifies exact paths and the site's
// current Privacy declarations without sending the plan to the browser.
export function parseDraft(
	draft: ReturnType<typeof draftFor>,
	privacy: boolean,
): FunnelInput | string {
	const name = draft.name.trim();
	const slug = draft.slug ?? suggestSlug(name);
	const window_days = Number(draft.days);
	if (!name || name.length > 100 || /\p{Cc}/u.test(name))
		return "Enter a name of up to 100 characters.";
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug) || slug.length > 63)
		return "Use up to 63 lowercase letters, digits and single dashes for the slug.";
	if (!Number.isInteger(window_days) || window_days < 1 || window_days > 90)
		return "Choose a whole number of days from 1 to 90.";
	if (draft.steps.length < 2 || draft.steps.length > 8)
		return "Use 2 to 8 steps.";
	const steps: FunnelInput["steps"] = [];
	for (const [i, step] of draft.steps.entries()) {
		const label = `Step ${i + 1}`;
		const page = step.kind === "path";
		const text = step.value;
		if (
			page &&
			(!/^\/[^*?#\s\\]*$/.test(
				text.endsWith("/*") ? text.slice(0, -1) : text,
			) ||
				text.includes("//") ||
				text.length > 200)
		)
			return `${label} needs a page path such as /pricing or /docs/*.`;
		if (!page && (!text.trim() || text.length > 120 || /\p{Cc}/u.test(text)))
			return `${label} needs an event name of up to 120 characters.`;
		const filters: NonNullable<FunnelInput["steps"][number]["filters"]> = [];
		if (step.filters.length > 30)
			return `${label} can have at most 30 filters.`;
		for (const { key, type, value } of step.filters) {
			if (!key.trim() || key.length > 64 || key === "__proto__")
				return `${label} needs a property name of up to 64 characters.`;
			if (filters.some((f) => f.key === key))
				return `${label} can use each property only once.`;
			if (privacy && (type !== "string" || !publicValue(key, value, page)))
				return (
					label +
					" needs a declared public value such as p_docs for page_id, l_next for link_id, or primary or secondary for link_type."
				);
			if (
				type === "number" &&
				(!value.trim() || !Number.isFinite(Number(value)))
			)
				return `${label} needs a valid number.`;
			if (type === "boolean" && value !== "true" && value !== "false")
				return `${label} needs true or false.`;
			if (type === "string" && value.length > 500)
				return `${label} needs a text value of up to 500 characters.`;
			filters.push({
				key,
				value:
					type === "number"
						? Number(value)
						: type === "boolean"
							? value === "true"
							: value,
			});
		}
		steps.push({
			...(page ? { path: text } : { event: text }),
			...(filters.length ? { filters } : {}),
		});
	}
	const purpose = (Object.keys(purposes) as Array<keyof typeof purposes>).find(
		(key) => key === draft.purpose,
	);
	return { name, slug, window_days, steps, ...(purpose && { purpose }) };
}
