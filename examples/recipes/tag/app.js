// The tracker loads first. A blocked download must leave the page usable.
document.querySelector("#give").onclick = () => window.folkstats?.consent(true);
document.querySelector("#deny").onclick = () =>
	window.folkstats?.consent(false);
