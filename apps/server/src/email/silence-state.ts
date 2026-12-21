interface Observation {
	active: boolean;
	expected: boolean;
	history: boolean;
	open: boolean;
	returned: boolean;
}

/** An expected quiet hour never closes an outage. Only renewed activity does. */
export function silenceDecision(input: Observation) {
	if (input.open && input.returned) return "recover";
	const state = currentSilence(input);
	return state === "silent" ? (input.open ? "hold" : "open") : state;
}

/** A delayed worker may still owe a recovery while a new outage is underway. */
export function currentSilence(input: Observation) {
	if (!input.history) return "not_enough_history";
	if (input.open && !input.returned) return "silent";
	if (input.active) return "active";
	return input.expected ? "silent" : "quiet";
}
